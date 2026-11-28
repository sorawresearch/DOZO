"""Prepare calibrated RGB observations from ordinary images or a moving-camera video."""

import argparse
import base64
from io import BytesIO
import json
from pathlib import Path

import numpy as np
from PIL import Image

from dozo.core.paths import CONFIG_DIR
from .base_registration import rigid_transform



def cv_module():
    try:
        import cv2
        if not hasattr(cv2, 'aruco') or not hasattr(cv2.aruco, 'CharucoDetector'):
            raise ImportError()
    except ImportError as exc:
        raise ValueError("Install the optional OpenCV camera preparation environment from examples/reconstruction/requirements.txt.") from exc
    return cv2


def board_definition(cv, settings):
    columns, rows = settings['board_squares']
    square, marker = settings['square_m'], settings['marker_m']
    if not all(type(v) is int and 3 <= v <= 40 for v in (columns, rows)) or not 0 < marker < square <= 1:
        raise ValueError("Supply board squares [columns,rows] and measured marker_m < square_m.")
    dictionary = cv.aruco.getPredefinedDictionary(cv.aruco.DICT_4X4_1000)
    return cv.aruco.CharucoBoard((columns, rows), square, marker, dictionary)


def frames(cv, files, stride, maximum, max_pixels):
    emitted = 0
    for path in files:
        if path.suffix.lower() in ('.png','.jpg','.jpeg','.webp','.bmp','.tiff'):
            with Image.open(path) as photo:
                if photo.width * photo.height > max_pixels:
                    raise ValueError("Resize camera inputs to the configured pixel limit.")
            image = cv.imread(str(path), cv.IMREAD_COLOR)
            if image is None:
                raise ValueError("Unreadable photo: " + path.name)
            yield path.name, image
            emitted += 1
        else:
            capture = cv.VideoCapture(str(path))
            if not capture.isOpened():
                raise ValueError("Unreadable video: " + path.name)
            try:
                if capture.get(cv.CAP_PROP_FRAME_WIDTH) * capture.get(cv.CAP_PROP_FRAME_HEIGHT) > max_pixels:
                    raise ValueError("Resize the video to the configured pixel limit.")
                index = 0
                while emitted < maximum and capture.grab():
                    if index % stride == 0:
                        ok, image = capture.retrieve()
                        if ok:
                            yield f'{path.name}-frame-{index}', image
                            emitted += 1
                    index += 1
            finally:
                capture.release()
        if emitted >= maximum:
            break


def prepare(settings, files, stride=20, holdout_every=4):
    cv = cv_module()
    cv.setNumThreads(1)
    cfg = json.loads((CONFIG_DIR/'simulation/reconstruction.json').read_text())
    board = board_definition(cv, settings)
    detector = cv.aruco.CharucoDetector(board)
    board_xyz = board.getChessboardCorners()
    if stride < 1 or holdout_every < 2:
        raise ValueError("Use a positive video stride and every second or later frame for holdouts.")
    detections, size = [], None
    for name, photo in frames(cv, files, stride, cfg['max_views'], cfg['max_view_pixels']):
        if photo.shape[0] * photo.shape[1] > cfg['max_view_pixels']:
            raise ValueError("Resize input images or video to the configured pixel limit.")
        if sum(image[1].shape[0] * image[1].shape[1] for image in detections) + photo.shape[0]*photo.shape[1] > cfg['max_total_pixels']:
            raise ValueError("Camera preparation exceeds the total pixel budget.")
        current = (photo.shape[1],photo.shape[0])
        if size and size != current:
            raise ValueError("Camera calibration requires fixed resolution and zoom.")
        size = current
        corners, ids, _, _ = detector.detectBoard(photo)
        if ids is None or len(ids) < 12:
            continue
        ids = ids.ravel()
        order = np.argsort(ids)
        fit = order[np.arange(len(order)) % 4 != 0]
        check = order[np.arange(len(order)) % 4 == 0]
        detections.append((name, photo, board_xyz[ids], corners, fit, check))
    fits = [record for i, record in enumerate(detections) if i % holdout_every != holdout_every-1]
    if len(fits) < 4 or len(fits) == len(detections):
        raise ValueError("Capture four or more fitting views plus a separate held-out view, each showing at least 12 board corners.")
    # Intrinsics and distortion are fitted exclusively on the fit partition. Board corner IDs fix orientation.
    # Independent audit corners in every image are held out from the pose and lens fitting operations.
    rms, k, distortion, _, _ = cv.calibrateCamera([xyz[fit] for _,_,xyz,_,fit,_ in fits],
        [uv[fit] for _,_,_,uv,fit,_ in fits], size, None, None)
    world_board = np.asarray(rigid_transform(settings.get('world_from_board', [[1,0,0,0],[0,-1,0,0],[0,0,-1,0],[0,0,0,1]])))
    views, errors = [], []
    for i,(name,image,xyz,uv,fit,check) in enumerate(detections):
        ok, rv, tv = cv.solvePnP(xyz[fit], uv[fit], k, distortion)
        if not ok:
            raise ValueError(f"Could not estimate board pose in {name}.")
        residual, _ = cv.projectPoints(xyz[check], rv, tv, k, distortion)
        rmse = float(np.sqrt(np.mean(np.sum((residual.reshape(-1,2)-uv[check].reshape(-1,2))**2,axis=1))))
        rot = cv.Rodrigues(rv)[0]
        color_from_board = np.eye(4)
        color_from_board[:3,:3] = rot
        color_from_board[:3,3] = tv.ravel()
        output = cv.cvtColor(cv.undistort(image,k,distortion), cv.COLOR_BGR2RGB)
        data = BytesIO()
        Image.fromarray(output).save(data,'PNG')
        views.append(dict(id=name,split='holdout' if i%holdout_every==holdout_every-1 else 'fit',
                          intrinsics=k.tolist(),world_from_color=(world_board@np.linalg.inv(color_from_board)).tolist(),
                          rgb_png=base64.b64encode(data.getvalue()).decode()))
        errors.append(dict(view=name,independent_board_corners=len(check), reprojection_rmse_px=rmse))
    if not all(np.isfinite(x['reprojection_rmse_px']) and x['reprojection_rmse_px'] <= cfg['max_board_reprojection_px'] for x in errors):
        raise ValueError("Independent board reprojection error exceeds the configured limit. Inspect marker pitch, blur and camera zoom.")
    return {**{k:settings[k] for k in ('name','source','origin','objects')}, 'anchors':settings.get('anchors',[]),
            'schema':'dozo.reconstruction.photos.v1','views':views,
            'camera_estimation':{'method':'charuco_metric_board','dictionary':'DICT_4X4_1000','board_squares':settings['board_squares'],
             'square_m':settings['square_m'],'marker_m':settings['marker_m'],'world_from_board':world_board.tolist(),
             'fit_views':len(fits),'fit_rms_px':rms,'independent_corner_checks':errors}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action',required=True)
    marker=commands.add_parser('board', help='Create a ChArUco board PNG to print at the declared size.')
    marker.add_argument('settings', type=Path)
    marker.add_argument('output', type=Path)
    prep=commands.add_parser('prepare',help='Detect the board in photos/video, calibrate cameras, reserve holdouts and encode the image bundle.')
    prep.add_argument('settings',type=Path);prep.add_argument('output',type=Path);prep.add_argument('inputs',nargs='+',type=Path)
    prep.add_argument('--video-stride',default=20,type=int);prep.add_argument('--holdout-every',default=4,type=int)
    fit=commands.add_parser('fit',help='Reconstruct locally and export the scene draft, metric mesh and evidence.')
    fit.add_argument('bundle',type=Path);fit.add_argument('output',type=Path)
    args=parser.parse_args()
    if args.action=='board':
        cv=cv_module()
        settings=json.loads(args.settings.read_text())
        board=board_definition(cv, settings)
        width,height=settings['board_squares']
        Image.fromarray(board.generateImage((width*120,height*120))).save(args.output)
    elif args.action=='prepare':
        out=prepare(json.loads(args.settings.read_text()),args.inputs,args.video_stride,args.holdout_every)
        args.output.write_text(json.dumps(out,allow_nan=False))
    else:
        from .reconstruction import reconstruct
        assets=json.loads((CONFIG_DIR/'simulation/scene-studio.json').read_text())['assets']
        scene,receipt,mesh=reconstruct(json.loads(args.bundle.read_text()), {asset['id']:asset for asset in assets})
        args.output.mkdir(parents=True,exist_ok=False)
        (args.output/'scene.json').write_text(json.dumps(scene,indent=2))
        (args.output/'receipt.json').write_text(json.dumps(receipt,indent=2))
        (args.output/'mesh.usda').write_bytes(mesh)


if __name__ == '__main__':
    main()
