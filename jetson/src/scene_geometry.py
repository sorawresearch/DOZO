"""RGB-D geometry in metres; camera/table frames are independent of robot extrinsics."""
import json
import os
from pathlib import Path
import numpy as np

VERTEX=np.dtype([('x','<f4'),('y','<f4'),('z','<f4'),('red','u1'),('green','u1'),('blue','u1'),('u','<u2'),('v','<u2')])


def _vertex_count(stream):
    header=[]
    for _ in range(32):
        line=stream.readline(256)
        header.append(line)
        if line==b'end_header\n':break
    else:raise ValueError('Invalid PLY header')
    if header[:2]!=[b'ply\n',b'format binary_little_endian 1.0\n']:
        raise ValueError('Unsupported cloud format')
    count=int(next(line for line in header if line.startswith(b'element vertex ')).split()[-1])
    if not 0<count<=30000:raise ValueError('Cloud vertex count outside expected bounds')
    return count


def cloud_count(path):
    """Use the native producer's finite-point count only for the exact published inode."""
    with path.open("rb") as stream:
        info = os.fstat(stream.fileno())
        generation = f"{info.st_dev}/{info.st_ino}/{info.st_ctime_ns // 10**9}/{info.st_ctime_ns % 10**9}/{info.st_size}"
        try:
            meta = json.loads(path.with_name("cloud-meta.json").read_bytes())
        except (FileNotFoundError, ValueError):
            meta = {}
        if isinstance(meta, dict) and meta.get("ply_generation") == generation:
            count = _vertex_count(stream)
            if count != meta.get("vertices") or stream.tell() + count * VERTEX.itemsize != info.st_size:
                raise ValueError("Cloud metadata and payload disagree")
            return count
    # Older captures and publication races still get the full payload validation.
    return len(read_cloud(path)[0])


def read_cloud(path):
    with Path(path).open('rb') as stream:
        count = _vertex_count(stream)
        payload=stream.read(count*VERTEX.itemsize+1)
    if len(payload)!=count*VERTEX.itemsize:raise ValueError('Incomplete cloud')
    raw=np.frombuffer(payload,dtype=VERTEX)
    points=np.column_stack([raw[k] for k in ['x','y','z']])
    colors=np.column_stack([raw[k] for k in ['red','green','blue']])
    pixels=np.column_stack([raw[k] for k in ['u','v']])
    if not np.all(np.isfinite(points)):raise ValueError('Non-finite cloud points')
    return points,colors,pixels


def table_frame(points,colors):
    """Estimate a white tabletop and define +X toward camera-image right, +Z above table."""
    p=np.asarray(points,float)
    white=(np.min(colors,axis=1)>100)&(np.ptp(colors.astype(float),axis=1)<45)
    candidates=p[white]
    if len(candidates)<300:raise ValueError('Not enough tabletop candidates')
    rng=np.random.default_rng(7)
    candidates=candidates[::max(1,len(candidates)//5000)]
    best=np.zeros(len(candidates),bool)
    for _ in range(100):
        a,b,c=candidates[rng.choice(len(candidates),3,replace=False)]
        n=np.cross(b-a,c-a)
        if np.linalg.norm(n)<1e-8:continue
        n/=np.linalg.norm(n)
        mask=np.abs((candidates-a)@n)<0.005
        if mask.sum()>best.sum():best=mask
    if best.sum()<300:raise ValueError('Table plane not found')
    center=candidates[best].mean(axis=0)
    _,_,vt=np.linalg.svd(candidates[best]-center,full_matrices=False)
    normal=vt[-1]
    if normal@center>0:normal=-normal
    x=np.array([1.,0,0])-normal*normal[0]
    x/=np.linalg.norm(x)
    y=np.cross(normal,x)
    rotation=np.stack([x,y,normal])
    origin=normal*(normal@center)
    transform=np.eye(4)
    transform[:3,:3]=rotation
    transform[:3,3]=-rotation@origin
    residual=(candidates[best]-center)@normal
    return transform,dict(method='depth_table_plane_estimate',inliers=int(best.sum()),
                          candidates=len(candidates),rmse_m=float(np.sqrt(np.mean(residual**2))),
                          camera_height_m=float(np.linalg.norm(origin)))


def transform_points(transform,points):
    return np.asarray(points)@transform[:3,:3].T+transform[:3,3]


def load_extrinsics(root):
    import json
    config=root/'environment/scene-extrinsics.json'
    error_message=None
    try:
        extrinsics=json.loads(config.read_text()) if config.exists() else {'arms':{}}
        if not isinstance(extrinsics,dict) or not isinstance(extrinsics.get('arms'),dict):
            raise ValueError('arms must be an object')
        for name,record in extrinsics['arms'].items():
            if record is None:continue
            if not isinstance(record,dict):raise ValueError(f'{name}: invalid record')
            if record.get('status')!='calibrated':continue
            t=np.asarray(record.get('T_color_optical_urdf_root'),float)
            if (t.shape!=(4,4) or not np.all(np.isfinite(t))
                or not np.allclose(t[3],[0,0,0,1],atol=1e-6)
                or not np.allclose(t[:3,:3].T@t[:3,:3],np.eye(3),atol=1e-5)
                or not np.isclose(np.linalg.det(t[:3,:3]),1,atol=1e-5)):
                raise ValueError(f'{name}: invalid rigid transform')
    except (OSError,ValueError,TypeError) as error:
        extrinsics={'arms':{}}
        error_message=str(error)
    return extrinsics, error_message
