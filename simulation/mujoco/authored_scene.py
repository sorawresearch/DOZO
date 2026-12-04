"""Run a Scene Studio placement using MuJoCo's own MJCF, physics, and EGL renderer."""
import json
import os
from pathlib import Path
import sys
from xml.etree import ElementTree as ET

os.environ.setdefault('MUJOCO_GL','egl')
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT/'runtime'))

import mujoco
import numpy as np
from scipy.spatial.transform import Rotation
from dozo.scenes.capture import camera, record
from dozo.scenes.world_camera import CameraProjection
from model import add_roarm


def vector(numbers):
    return ' '.join(map(str,numbers))


class Backend:
    version = mujoco.__version__

    def __init__(self,folder,plan):
        self.plan=plan
        cfg=plan['settings']
        environment=plan['scene'].get('environment', {})
        gain=environment.get('light_gain', 1.)
        template=ET.Element('mujoco',model='DOZO authored scene')
        ET.SubElement(template,'compiler',angle='radian',balanceinertia='true')
        option = ET.SubElement(template,'option',timestep=str(1/cfg['physics_hz']),integrator='implicitfast')
        if 'target_id' in plan:
            native = plan['grasp']['mujoco']
            option.set('cone', 'elliptic')
            option.set('iterations', str(native['solver_iterations']))
            defaults = ET.SubElement(template, 'default')
            ET.SubElement(defaults, 'geom', friction=vector(native['friction']), condim='4')
        visual=ET.SubElement(template,'visual')
        width,height=cfg['image_size_px']
        ET.SubElement(visual,'global',offwidth=str(width),offheight=str(height))
        ET.SubElement(visual,'headlight',ambient=vector([.45*gain]*3))
        assets = ET.SubElement(template,'asset')
        body=ET.SubElement(template,'worldbody')
        ground_rgba = '.30 .33 .35 1'
        if color := environment.get('ground_color'):
            ground_rgba = vector([int(color[i:i+2], 16)/255 for i in (1, 3, 5)] + [1.])
        ET.SubElement(body,'geom',name='floor',type='plane',size='0 0 .04',rgba=ground_rgba)
        light = ET.SubElement(body,'light',pos='1 -.7 2',dir='-.2 .3 -1')
        if 'light_gain' in environment:
            light.set('diffuse', vector([.7*gain]*3))
        ET.SubElement(template,'actuator')
        self.projection = None
        if spec := plan.get('capture_camera'):
            self.projection = CameraProjection(spec, [width, height])
            eye, right, up, fovy = self.projection.eye, self.projection.right, self.projection.up, self.projection.fovy
        else:
            eye,target=camera(plan)
            back=eye-target
            back/=np.linalg.norm(back)
            right=np.cross([0,0,1],back)
            right/=np.linalg.norm(right)
            up=np.cross(back,right)
            fovy=cfg['camera_fovy_deg']
        ET.SubElement(body,'camera',name='studio',pos=vector(eye),xyaxes=vector([*right,*up]),fovy=str(fovy))
        self.summary=[]
        self.prefixes={}
        self.geoms={}
        for i,obj in enumerate(plan['scene']['objects']):
            spec=plan['scene']['assets'][obj['asset_id']]
            kind=spec['kind']
            prefix=f'obj{i}_'
            rotor=Rotation.from_euler('xyz',obj['rotation_deg'],degrees=True)
            parent=ET.SubElement(body,'body',name=prefix+'base',pos=vector(obj['position_m']),
                                 quat=vector(rotor.as_quat(scalar_first=True)))
            if kind=='robot':
                add_roarm(template,parent,ROOT/'mujoco/description',plan['grasp']['mujoco'],prefix)
                self.prefixes[obj['id']]=prefix
                physics='world-anchored articulated URDF'
            elif kind in ('table','box'):
                shape = plan.get('reconstructed_meshes', {}).get(obj['id'], {})
                color=obj.get('color', shape.get('color', spec['color']))
                rgba=[int(color[j:j+2],16)/255 for j in (1,3,5)] + [1.]
                size=np.array(spec['size_m'])*obj['scale']
                geom=prefix+'geom'
                # Free joints belong on top-level bodies. Geometry is offset from its authored bottom-center anchor.
                if kind=='box':
                    ET.SubElement(parent,'freejoint',name=prefix+'free')
                collider = ET.SubElement(parent,'geom',name=geom,type='box',size=vector(size/2),
                              pos=vector([0,0,size[2]/2]),rgba=vector(rgba),density=str(cfg['dynamic_box_density_kg_m3']))
                if shape:
                    # Optics follow the same bottom-centred local frame as the collider. Exclude
                    # measured surface triangles from both contact and mass/inertia computation.
                    points = np.asarray(shape['vertices'], dtype=float)
                    quads = np.asarray(shape['faces'], dtype=int)
                    triangles = np.concatenate((quads[:,[0,1,2]], quads[:,[0,2,3]]))
                    surface_name = prefix+'optical'
                    ET.SubElement(assets, 'mesh', name=surface_name, vertex=vector(points.ravel()),
                                  face=vector(triangles.ravel()), scale=vector(obj['scale']))
                    collider.set('rgba', vector([*rgba[:3],0]))
                    ET.SubElement(parent,'geom',name=surface_name,type='mesh',mesh=surface_name,rgba=vector(rgba),
                                  contype='0',conaffinity='0',mass='0')
                self.geoms[obj['id']]=geom
                physics='dynamic box' if kind=='box' else 'static support'
            else:
                raise ValueError('This USD asset requires Isaac Sim')
            self.summary.append({'object_id':obj['id'],'asset_id':obj['asset_id'],'kind':kind,'physics':physics})
            if obj['id'] in plan.get('reconstructed_meshes', {}):
                self.summary[-1].update(visual='measured visual hull', collision='cuboid')
        if surface := environment.get('support_contact'):
            # Explicit pair coefficients isolate the measured support from the gripper pads.
            target_geom = self.geoms[surface['target_id']]
            support_geom = 'floor' if surface['support_id'] == '@ground' else self.geoms[surface['support_id']]
            mu = surface['sliding_friction']
            _, twist, roll = plan['grasp']['mujoco']['friction']
            ET.SubElement(ET.SubElement(template, 'contact'), 'pair', name='support_measurement',
                          geom1=target_geom, geom2=support_geom, condim='4', friction=vector([mu,mu,twist,roll,roll]),
                          **({'solref':vector(surface['mujoco_solref'])} if 'mujoco_solref' in surface else {}))
        ET.indent(template)
        ET.ElementTree(template).write(folder/'scene.xml')
        self.model=mujoco.MjModel.from_xml_path(str(folder/'scene.xml'))
        self.data=mujoco.MjData(self.model)
        self.controls={}
        self.joints={}
        for name,prefix in self.prefixes.items():
            names=[prefix+j for j in ('link1','link2','link3','link4','link5','gripper_link')]
            self.controls[name]=[self.model.actuator(j).id for j in names]
            self.joints[name]=[int(self.model.joint(j).qposadr[0]) for j in names]
        self.selected=plan['robot_id']
        if 'target_id' in plan:
            self.cube_geom = self.model.geom(self.geoms[plan['target_id']]).id
            prefix = self.prefixes[self.selected]
            self.pad_geoms = {self.model.geom(prefix + name).id for name in ('fixed_pad', 'moving_pad')}
            self.support_geoms = {self.model.geom('floor').id}
            self.support_geoms.update(self.model.geom(self.geoms[item['object_id']]).id
                                      for item in self.summary if item['kind'] == 'table')

        self.renderer=mujoco.Renderer(self.model,height=height,width=width)

    def reset(self,active):
        mujoco.mj_resetData(self.model,self.data)
        for name,idx in self.controls.items():
            q=active if self.selected==name else np.r_[self.plan['grasp']['scene']['home_arm_rad'],self.plan['grasp']['motion']['open_jaw_rad']]
            self.data.qpos[self.joints[name]]=q
            self.data.ctrl[idx]=q
        mujoco.mj_forward(self.model,self.data)
        mujoco.mj_step(self.model,self.data,nstep=self.plan['settings']['settle_steps'])

    def advance(self,q):
        if self.selected:
            self.data.ctrl[self.controls[self.selected]]=q
        cfg=self.plan['settings']
        mujoco.mj_step(self.model,self.data,nstep=cfg['physics_hz']//cfg['fps'])
        mujoco.mj_forward(self.model,self.data)

    def grasp_sample(self):
        touching = set()
        for contact in self.data.contact:
            if contact.efc_address >= 0 and self.cube_geom in (contact.geom1, contact.geom2):
                touching.update((contact.geom1, contact.geom2))
        return [float(self.data.geom(self.cube_geom).xpos[2]), len(touching & self.pad_geoms),
                bool(touching & self.support_geoms)]

    def advance_grasp(self, joints):
        self.data.ctrl[self.controls[self.selected]] = joints
        cfg = self.plan['settings']
        samples = []
        for _ in range(cfg['physics_hz'] // cfg['fps']):
            mujoco.mj_step(self.model, self.data)
            mujoco.mj_forward(self.model, self.data)
            samples.append(self.grasp_sample())
        return samples

    def frame(self):
        self.renderer.update_scene(self.data,camera='studio')
        image = self.renderer.render()
        return self.projection.rgb(image) if self.projection else image.copy()

    def control_joints(self):
        return self.data.qpos[self.joints[self.selected]].copy()

    def control_bounds(self):
        index = self.controls[self.selected]
        return self.model.jnt_range[self.model.actuator_trnid[index, 0]]

    def tcp_for(self, joints):
        # Probe a scratch kinematic state; the actual control state never teleports.
        if not hasattr(self, "_kinematics"):
            self._kinematics = mujoco.MjData(self.model)
        scratch = self._kinematics
        scratch.qpos[:] = self.data.qpos
        scratch.qpos[self.joints[self.selected]] = joints
        mujoco.mj_kinematics(self.model, scratch)
        return self._tcp(scratch)

    def tcp(self):
        return self._tcp(self.data)

    def _tcp(self, data):
        site=data.site(self.prefixes[self.selected]+'grasp')
        result=np.eye(4)
        result[:3,3],result[:3,:3]=site.xpos,site.xmat.reshape(3,3)
        return result

    def state(self):
        return {'joints_rad':{k:self.data.qpos[v].tolist() for k,v in self.joints.items()},
                'body_centers_m':{k:self.data.geom(v).xpos.tolist() for k,v in self.geoms.items()},
                'contacts':self.data.ncon}


if __name__=='__main__':
    folder=Path(sys.argv[1])
    plan=json.loads((folder/'plan.json').read_text())
    backend=Backend(folder,plan)
    try:
        record(folder,plan,backend)
    finally:
        backend.renderer.close()
