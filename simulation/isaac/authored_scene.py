"""Compose an immutable Scene Studio placement into a headless native Isaac/PhysX world."""
import json
import os
from pathlib import Path
import sys
import traceback

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
# A renderer with a cold shader cache can return an empty buffer after the warmup renders.
FRAME_RENDERS = 120
sys.path.insert(0, str(ROOT/'runtime'))


def execute(folder, plan):
    from isaacsim import SimulationApp
    app = SimulationApp({'headless':True,'renderer':'RayTracedLighting','multi_gpu':False})
    try:
        import numpy as np
        import omni.replicator.core as rep
        import omni.usd
        from isaacsim.core.utils.semantics import add_labels
        from PIL import Image, ImageDraw
        from isaacsim.core.api import World
        from isaacsim.core.prims import Articulation, RigidPrim
        from pxr import Gf, Usd, UsdGeom, UsdLux, UsdPhysics
        from scipy.spatial.transform import Rotation
        from dozo.scenes.capture import camera, record, write_json
        from dozo.scenes.world_camera import CameraProjection
        from dozo.scenes.action_schema import POLICY_TCP
        from roarm_scene import add_roarm, box, quat
        from scene_materials import materials
        from dozo.scenes.reconstruction_mesh import usd_surface

        cfg = plan['settings']
        engine = plan['grasp']['isaac']
        world = World(stage_units_in_meters=1,physics_dt=1/cfg['physics_hz'],rendering_dt=1/cfg['fps'],device='cpu')
        stage = omni.usd.get_context().get_stage()
        UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.z)
        UsdGeom.SetStageMetersPerUnit(stage, 1)

        environment = plan['scene'].get('environment', {})
        gain = environment.get('light_gain', 1.)
        surface = environment.get('support_contact', {})
        material, contact_material = materials(stage, engine['friction'], surface)
        def linear_color(hex_color):
            rgb = np.array([int(hex_color[i:i+2],16)/255 for i in (1,3,5)])
            return np.where(rgb <= .04045, rgb/12.92, ((rgb+.055)/1.055)**2.4)
        ground_color = linear_color(environment['ground_color']) if 'ground_color' in environment else cfg['ground_color_linear']
        span = cfg['ground_span_m']
        box(stage,'/World/Ground',(0,0,-.05),(span,span,.1),ground_color,
            contact_material if surface.get('support_id') == '@ground' else material, engine['contact_offset_m'])
        UsdLux.DomeLight.Define(stage,'/World/Sky').CreateIntensityAttr(cfg['dome_intensity']*gain)
        key = UsdLux.DistantLight.Define(stage,'/World/Key')
        key.CreateIntensityAttr(cfg['distant_intensity']*gain)
        key.AddRotateXYZOp().Set((30.,-25.,0.))

        arms, bodies, summary = {}, {}, []
        contacts = []
        if 'target_id' in plan:
            prims = {obj['id']: f'/World/Object_{i}' for i, obj in enumerate(plan['scene']['objects'])}
            arm_path = prims[plan['robot_id']]
            contacts = [arm_path + '/link5/fixed_pad', arm_path + '/gripper_link/moving_pad', '/World/Ground']
            contacts.extend(prims[obj['id']] + ('/Body/Collision' if obj['id'] in plan.get('reconstructed_meshes', {}) else '/Body') for obj in plan['scene']['objects']
                            if plan['scene']['assets'][obj['asset_id']]['kind'] == 'table')
        for ix,obj in enumerate(plan['scene']['objects']):
            definition = plan['scene']['assets'][obj['asset_id']]
            kind = definition['kind']
            path = '/World/Object_'+str(ix)
            name = obj['id']
            pos = np.array(obj['position_m'],dtype=float)
            rot = Rotation.from_euler('xyz',obj['rotation_deg'],degrees=True)
            scaling = np.array(obj['scale'],dtype=float)
            item = {'object_id':name,'asset_id':obj['asset_id'],'kind':kind,'prim':path}
            summary.append(item)
            if kind == 'robot':
                transform = np.eye(4)
                transform[:3,:3],transform[:3,3] = rot.as_matrix(),pos
                locals_, bounds, names = add_roarm(stage,path,ROOT/'mujoco/description',transform,engine,material)
                arm = world.scene.add(Articulation(path,name='arm_'+str(ix)))
                arms[name] = (arm,names,locals_,transform,bounds)
                item.update(joints=names,physics='world-anchored articulated URDF')
                continue
            wrapper = UsdGeom.Xform.Define(stage,path)
            if kind in ('box','table'):
                shape = plan.get('reconstructed_meshes', {}).get(name, {})
                color = linear_color(obj.get('color', shape.get('color', definition['color'])))
                assigned = contact_material if name in (surface.get('target_id'), surface.get('support_id')) else material
                size = np.array(definition['size_m'])*scaling
                center = (0., 0., size[2]/2)
                mass = cfg['dynamic_box_density_kg_m3']*np.prod(size) if kind=='box' else None
                if shape:
                    # Keep the rigid body's origin at its observed center for contact and lift evidence.
                    body = UsdGeom.Xform.Define(stage, path+'/Body')
                    body.AddTranslateOp().Set(Gf.Vec3d(*center))
                    collider = box(stage,path+'/Body/Collision',(0.,0.,0.),size,color,assigned,engine['contact_offset_m'])
                    collider.MakeInvisible()
                    if mass:
                        UsdPhysics.RigidBodyAPI.Apply(body.GetPrim())
                        UsdPhysics.MassAPI.Apply(body.GetPrim()).CreateMassAttr(mass)
                    usd_surface(stage, path+'/Body/Surface', shape, scaling, center, color)
                    item.update(visual='measured visual hull', collision='cuboid')
                else:
                    body = box(stage,path+'/Body',center,size,color,assigned,engine['contact_offset_m'],mass)
                item['physics'] = 'dynamic box' if kind == 'box' else 'static support'
                if kind=='box':
                    kwargs = {'contact_filter_prim_paths_expr': contacts} if name == plan.get('target_id') else {}
                    bodies[name] = world.scene.add(RigidPrim(str(body.GetPath()),name='body_'+str(ix),
                                                             reset_xform_properties=False, **kwargs))
            else:
                source = ROOT / plan['usd_files'][obj['asset_id']]
                native = Usd.Stage.Open(str(source))
                if not native or not native.GetDefaultPrim():
                    raise ValueError('A referenced USD requires a valid default prim')
                anchor = UsdGeom.Xform.Define(stage,path+'/Anchor')
                units = UsdGeom.Xform.Define(stage,path+'/Anchor/Units')
                m = UsdGeom.GetStageMetersPerUnit(native)
                if UsdGeom.GetStageUpAxis(native)==UsdGeom.Tokens.y:
                    units.AddRotateXOp().Set(90.)
                units.AddScaleOp().Set(Gf.Vec3f(m,m,m))
                asset = stage.DefinePrim(str(units.GetPath())+'/Asset')
                if not asset.GetReferences().AddReference(str(source)):
                    raise ValueError('Could not compose referenced asset '+str(source))
                bbox = UsdGeom.BBoxCache(Usd.TimeCode.Default(),[UsdGeom.Tokens.default_,UsdGeom.Tokens.render,UsdGeom.Tokens.proxy]).ComputeWorldBound(asset).ComputeAlignedRange()
                if bbox.IsEmpty():
                    raise ValueError('Referenced USD contains no geometry bounds')
                minimum, maximum = np.array(bbox.GetMin()), np.array(bbox.GetMax())
                center = (minimum+maximum)/2
                anchor.AddTranslateOp().Set(Gf.Vec3d(-center[0],-center[1],-minimum[2]))
                # Keep native rigid bodies and colliders. SimReady files commonly instance collider meshes.
                prims = list(Usd.PrimRange(asset,Usd.TraverseInstanceProxies()))
                rigid = [p for p in prims if p.HasAPI(UsdPhysics.RigidBodyAPI)]
                colliders = [p for p in prims if p.HasAPI(UsdPhysics.CollisionAPI)]
                if not colliders:
                    if rigid:
                        raise ValueError('USD declares rigid bodies but no collision shapes')
                    meshes = [p for p in prims if p.IsA(UsdGeom.Mesh)]
                    if not meshes or any(p.IsInstanceProxy() for p in meshes):
                        raise ValueError('Visual USD needs editable meshes or authored collision geometry')
                    for mesh in meshes:
                        UsdPhysics.CollisionAPI.Apply(mesh)
                    colliders = meshes
                wrapper.AddTranslateOp().Set(Gf.Vec3d(*pos))
                wrapper.AddOrientOp(UsdGeom.XformOp.PrecisionFloat).Set(quat(rot))
                wrapper.AddScaleOp().Set(Gf.Vec3f(*scaling))
                item.update(physics='authored rigid bodies' if rigid else 'static collider',
                            native_extent_m=(maximum-minimum).tolist(),rigid_bodies=len(rigid),colliders=len(colliders),
                            usd_source=plan['usd_files'][obj['asset_id']])
                if len(rigid)==1 and not rigid[0].IsInstanceProxy():
                    bodies[name] = world.scene.add(RigidPrim(str(rigid[0].GetPath()),name='body_'+str(ix),reset_xform_properties=False))
                continue
            wrapper.AddTranslateOp().Set(Gf.Vec3d(*pos))
            wrapper.AddOrientOp(UsdGeom.XformOp.PrecisionFloat).Set(quat(rot))
        for ix,item in enumerate(summary):
            add_labels(stage.GetPrimAtPath(item['prim']),[f'dozo_object_{ix}'],instance_name='class')
        width,height = cfg['image_size_px']
        projection = CameraProjection(plan['capture_camera'], [width, height]) if plan.get('capture_camera') else None
        eye, target = camera(plan)
        up = projection.up if projection else [0, 0, 1]
        view = UsdGeom.Camera.Define(stage,'/World/StudioCamera')
        view.AddTransformOp().Set(Gf.Matrix4d().SetLookAt(Gf.Vec3d(*eye),Gf.Vec3d(*target),Gf.Vec3d(*up)).GetInverse())
        vertical_aperture = 2*10*np.tan(np.radians((projection.fovy if projection else cfg['camera_fovy_deg'])/2))
        view.CreateFocalLengthAttr(10.)
        view.CreateVerticalApertureAttr(vertical_aperture)
        view.CreateHorizontalApertureAttr(vertical_aperture*width/height)
        view.CreateClippingRangeAttr((0.005,max(10.,10.*np.linalg.norm(eye-target))))
        stage.Export(str(folder/'scene.usdc'))
        product = rep.create.render_product('/World/StudioCamera',(width,height))
        rgb = rep.AnnotatorRegistry.get_annotator('rgb')
        rgb.attach(product)
        semantic = rep.AnnotatorRegistry.get_annotator('semantic_segmentation',init_params={'colorize':False})
        semantic.attach(product)
        selected = plan['robot_id']

        class Backend:
            best_visibility = None

            def inspect(self, image, episode, step):
                # The RT renderer assigns one semantic ID to each visible pixel. A projected
                # 3-D box alone cannot distinguish a fully hidden object from a visible one.
                packet = semantic.get_data()
                if not isinstance(packet,dict) or not packet.get('info'):
                    return
                raw = np.asarray(packet['data']).squeeze()
                if raw.shape != image.shape[:2]:
                    return
                if projection:
                    raw = projection.labels(raw)
                labels = packet['info'].get('idToLabels',{})
                mask = np.zeros(raw.shape,dtype=np.uint16)
                metadata = []
                for ix,item in enumerate(summary):
                    tag = f'dozo_object_{ix}'
                    ids = [int(k) for k,v in labels.items() if isinstance(v,dict) and
                           tag in [name.strip() for name in str(v.get('class','')).split(',')]]
                    yy,xx = np.where(np.isin(raw,ids)) if ids else (np.array([]),np.array([]))
                    if len(xx):
                        mask[yy,xx] = ix+1
                    bounds = [int(xx.min()),int(yy.min()),int(xx.max()),int(yy.max())] if len(xx) else None
                    metadata.append(dict(id=item['object_id'],asset_id=item['asset_id'],kind=item['kind'],
                                         mask_value=ix+1,visible_pixels=len(xx),bbox_xyxy_px=bounds))
                imported = [item['visible_pixels'] for item in metadata if item['kind']=='usd']
                score = (min(imported,default=0), sum(item['visible_pixels']>0 for item in metadata))
                if self.best_visibility is not None and score<=self.best_visibility:
                    return
                self.best_visibility = score
                rgb_frame = Image.fromarray(image)
                rgb_frame.save(folder/'inspection-rgb.png')
                Image.fromarray(mask).save(folder/'instance-mask.png')
                annotated = rgb_frame.copy()
                pen = ImageDraw.Draw(annotated)
                for item in metadata:
                    bounds = item['bbox_xyxy_px']
                    if not bounds: continue
                    pen.rectangle(bounds,outline='#ffb638',width=2)
                    x,y = bounds[:2]
                    label = item['id']
                    tx,ty = min(x,max(0,width-7*len(label)-4)), max(0,y-14)
                    pen.rectangle((tx,ty,tx+7*len(label)+4,ty+13),fill='#181818')
                    pen.text((tx+2,ty),label,fill='white')
                annotated.save(folder/'inspection.png')
                write_json(folder/'visibility.json',dict(schema_version=1,method='RTX semantic segmentation',
                    scene_id=plan['scene']['id'],image_size_px=[width,height],episode=episode,frame=step,
                    rgb='inspection-rgb.png',mask='instance-mask.png',objects=metadata))

            def reset(self, active):
                world.reset()
                self.indices = {}
                for name,(arm,names,_,_,_) in arms.items():
                    q = active if selected==name else np.r_[plan['grasp']['scene']['home_arm_rad'],plan['grasp']['motion']['open_jaw_rad']]
                    indices = [arm.get_dof_index(j) for j in names]
                    self.indices[name]=indices
                    values = q[None,:].astype(np.float32)
                    arm.set_joint_positions(values,joint_indices=indices)
                    arm.set_joint_velocities(np.zeros_like(values),joint_indices=indices)
                    arm.set_joint_position_targets(values,joint_indices=indices)
                for _ in range(cfg['settle_steps']):
                    world.step(render=False)
                for _ in range(cfg['warmup_renders']):
                    world.render()

            def advance(self,q):
                if selected:
                    arms[selected][0].set_joint_position_targets(q[None,:].astype(np.float32),joint_indices=self.indices[selected])
                for _ in range(cfg['physics_hz']//cfg['fps']):
                    world.step(render=False)
                world.render()

            def grasp_sample(self):
                cube = bodies[plan['target_id']]
                forces = np.linalg.norm(cube.get_contact_force_matrix(dt=1/cfg['physics_hz']).reshape(-1, 3), axis=1)
                if len(forces) != len(contacts):
                    raise RuntimeError("Incomplete PhysX grasp contact filters")
                touching = forces > engine['contact_threshold_n']
                return [float(cube.get_world_poses()[0][0, 2]), int(touching[:2].sum()), bool(touching[2:].any())]

            def advance_grasp(self, q):
                arms[selected][0].set_joint_position_targets(q[None,:].astype(np.float32),joint_indices=self.indices[selected])
                samples = []
                for _ in range(cfg['physics_hz'] // cfg['fps']):
                    world.step(render=False)
                    samples.append(self.grasp_sample())
                world.render()
                return samples

            def frame(self):
                # Rendering without a physics step leaves the trial state unchanged.
                for _ in range(FRAME_RENDERS):
                    data = np.asarray(rgb.get_data())
                    if data.shape == (height,width,4):
                        break
                    world.render()
                else:
                    raise RuntimeError("The Isaac RTX camera delivered no frame.")
                frame = data[:,:,:3]
                return projection.rgb(frame) if projection else frame.copy()

            def joints(self,name):
                return np.asarray(arms[name][0].get_joint_positions(joint_indices=self.indices[name]))[0]

            def control_joints(self):
                return self.joints(selected)

            def control_bounds(self):
                return arms[selected][4]

            def tcp(self):
                return self.tcp_for(self.control_joints())

            def tcp_for(self, joints):
                # Reconstruct the physical TCP from *measured* PhysX joint angles and URDF origins.
                # local[0] is the fixed base, local[1:6] are its five positioning joints.
                _,_,local,base,_ = arms[selected]
                h = base @ local[0]
                for t,angle in zip(local[1:6],joints[:5]):
                    motion = np.eye(4)
                    motion[:3,:3] = Rotation.from_euler('z',angle).as_matrix()
                    h = h @ t @ motion
                h[:3,3] += h[:3,:3] @ POLICY_TCP["translation_m"]
                return h

            def state(self):
                return {'joints_rad':{k:self.joints(k).tolist() for k in arms},
                        'body_centers_m':{k:np.asarray(v.get_world_poses()[0])[0].tolist() for k,v in bodies.items()}}

        backend = Backend()
        backend.summary = summary
        from isaacsim.core.version import get_version
        backend.version = '.'.join(map(str,get_version()[:3]))
        write_json(folder/'progress.json',{'stage':'Starting PhysX and RTX camera','progress':0})
        record(folder,plan,backend)
    except BaseException:
        traceback.print_exc()
        sys.stderr.flush()
        raise
    finally:
        # SimulationApp.close normally terminates the Python process. The host
        # validates the report and its artifacts in addition to the exit code.
        app.close()


if __name__ == '__main__':
    folder = Path(sys.argv[1])
    execute(folder,json.loads((folder/'plan.json').read_text()))
