"""GPU admission, immutable scene plans and atomic finalization for native scene runs."""
import argparse
from contextlib import ExitStack
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import uuid

from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native
from dozo.scenes.action_schema import ACTION_SCHEMA
from dozo.scenes.tasks import GraspYellowCube, configured_task, recorded_task
from dozo.core.research_config import ConfigChanged
from dozo.simulation.protocols import digest
from dozo.training import gpu_devices
from dozo.training.vla_runs import file_digest, locked, read, write

RUN_ID = re.compile(r'scene-run-[0-9a-f]{32}')
ACTIVE = {'starting','running'}
from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT as PACKAGE

CONFIG = CONFIG_DIR / "simulation"
OUTPUTS = {'latest_frame':'frame.jpg','replay':'replay.mp4','demonstrations':'demonstrations.json',
           'report':'report.json','log':'runtime.log','trace':'trace.jsonl','plan':'plan.json',
           'inspection':'inspection.png','inspection_rgb':'inspection-rgb.png','instance_mask':'instance-mask.png',
           'visibility':'visibility.json','policy_data':'rollout.npz','policy_log':'policy.log'}


def run_folder(root, identity):
    if not isinstance(identity,str) or not RUN_ID.fullmatch(identity):
        raise KeyError('Unknown scene run')
    folder = root/'var/dozo/scenes/runs'/identity
    if folder.is_symlink():
        raise IntegrityError('Invalid scene run directory')
    return folder


def native_name(engine):
    return 'scene.usdc' if engine == 'isaac' else 'scene.xml'


def sealed_outputs(folder, engine):
    """Pin the closed native files for every run mode before publishing completion.

    Episode NPZs already belong to their own hashed demonstration manifest.
    Process logs can receive final shutdown messages after the job is published.
    """
    required = {'report', 'plan', 'latest_frame', 'trace', 'replay', 'native_scene'}
    outputs = {**OUTPUTS, 'native_scene': native_name(engine)}
    hashes = {}
    for key, name in outputs.items():
        if key in ('log', 'policy_log'):
            continue
        path = folder / name
        if path.is_symlink() or (key in required and not path.is_file()):
            raise IntegrityError('A native run artifact is missing or invalid: ' + name)
        if path.is_file():
            hashes[key] = file_digest(path)
    return hashes


def status(folder):
    job = read(folder/'job.json')
    if job.get('id') != folder.name:
        raise IntegrityError('Stored scene run identity differs')
    if job['state'] in ACTIVE:
        with (folder/'owner.lock').open('a') as lease:
            if not locked(lease):
                job = read(folder/'job.json')
                if job['state'] in ACTIVE:
                    job.update(state='interrupted',stage='Interrupted',error='The native worker stopped before finalizing the run.')
                    write(folder/'job.json',job)
            if job['state'] in ACTIVE and (folder/'progress.json').is_file():
                job.update(read(folder/'progress.json'))
    base = '/api/scenes/runs/'+job['id']+'/files/'
    sealed = job.get("artifact_sha256", {}) if job["state"] == "completed" else {}
    for key,name in OUTPUTS.items():
        ready = key in {'log','plan','latest_frame','policy_log'} or job['state']=='completed' or (key=='trace' and job['mode']=='policy')
        pinned = key in sealed or job.get(key + '_sha256') or (key == 'plan' and job.get('plan_digest'))
        job[key] = base+name if ready and (pinned or (folder/name).is_file()) else None
    if job['latest_frame']:
        try:
            stamp = (folder/'frame.jpg').stat()
        except FileNotFoundError:
            pass  # The recorded URL can still report the missing artifact.
        else:
            job['frame_revision'] = str(stamp.st_mtime_ns)
            job['updated_at'] = max(job['updated_at'], stamp.st_mtime)
    native = native_name(job['engine'])
    job['native_scene'] = base+native if job['state']=='completed' and ('native_scene' in sealed or (folder/native).is_file()) else None
    return job


def episode_links(folder, job):
    """The completed job pins the manifest bytes; those bytes pin the NPZ files."""
    if job['state']!='completed' or not job.get('demonstrations_sha256'):
        return []
    path=folder/'demonstrations.json'
    try:
        with open_native(path) as source:
            raw = source.read()
    except (OSError, ValueError) as exc:
        raise IntegrityError('Archived episode manifest is missing or unreadable') from exc
    if hashlib.sha256(raw).hexdigest()!=job['demonstrations_sha256']:
        raise IntegrityError('Episode manifest failed its digest check')
    manifest=json.loads(raw)
    if manifest['scene_id']!=job['scene_id'] or manifest['scene_revision']!=job['scene_revision']:
        raise IntegrityError('Episode manifest belongs to another scene')
    rows=[]
    for episode in manifest['episodes']:
        name=episode['id']
        if not re.fullmatch(r'episode_[0-9]+',name) or episode['file']!='episodes/'+name+'.npz':
            raise IntegrityError('Invalid episode artifact path')
        row = {**{k:episode[k] for k in ('id','split','frames','sha256')},
               'url':f"/api/scenes/runs/{job['id']}/files/{episode['file']}"}
        if job.get('mode') == 'demonstrate' and job.get('task_id') == manifest.get('task_id') == GraspYellowCube.id:
            fields = ('task_success', 'minimum_hold_lift_mm', 'bilateral_hold_fraction', 'table_contact_steps', 'hold_seconds')
            row['grasp'] = {key: episode[key] for key in fields if key in episode}
        rows.append(row)
    return rows


def episode_file(folder, job, filename):
    if not re.fullmatch(r'episode_[0-9]+\.npz',filename):
        raise KeyError('Unknown episode')
    row=next((e for e in episode_links(folder,job) if e['id']+'.npz'==filename),None)
    if row is None:
        raise KeyError('Unpublished episode')
    directory=folder/'episodes'
    path=directory/filename
    if directory.is_symlink() or path.is_symlink() or not path.is_file():
        raise IntegrityError('Invalid episode artifact')
    return path, row['sha256']


def list_runs(root, include=None):
    base = root/'var/dozo/scenes/runs'
    rows = [status(p) for p in base.glob('scene-run-*') if RUN_ID.fullmatch(p.name) and
            (include is None or include(p.name)) and not p.is_symlink() and (p/'job.json').is_file()]
    return sorted(rows,key=lambda job:job['created_at'],reverse=True)


def plan_run(root,body,source=CONFIG,*,workspace="legacy"):
    from dozo.scenes import SceneStore
    if not isinstance(body,dict) or not {'scene_id','engine','mode'} <= set(body) <= {'scene_id','engine','mode','robot_id','checkpoint_id','checkpoint_digest','task_id','target_id','station_budget','adapter_pair','method'}:
        raise ValueError('Choose a saved scene, native engine and run mode')
    if body['engine'] not in ('isaac','mujoco') or body['mode'] not in ('preview','demonstrate','policy','control','adapter','method'):
        raise ValueError('Unknown native engine or mode')
    from .method_target import METHODS
    if (body['mode'] == 'method') != ('method' in body) or body.get('method', METHODS[0]) not in METHODS:
        raise ValueError('Select a registered method for a method run.')
    adapter_run = body['mode'] == 'adapter'
    if adapter_run and (body['engine'] != 'mujoco' or
            set(body) != {'scene_id','mode','engine','robot_id','adapter_pair'} or not body['robot_id']):
        raise ValueError("Select MuJoCo, a placed robot and a controller/scorer pair.")
    if not adapter_run and 'adapter_pair' in body:
        raise ValueError("A controller/scorer pair requires an adapter run.")
    checkpoint_fields = {'checkpoint_id','checkpoint_digest'} & body.keys()
    if body['mode'] == 'policy':
        if (len(checkpoint_fields)!=2 or not isinstance(body['checkpoint_id'], str)
                or not re.fullmatch(r'vla-[a-f0-9]{32}',body['checkpoint_id'])
                or not isinstance(body['checkpoint_digest'],str) or not re.fullmatch(r'[a-f0-9]{64}',body['checkpoint_digest'])):
            raise ValueError('Choose a checkpoint and its current artifact digest.')
    elif checkpoint_fields:
        raise ValueError('Model selection is only available for policy tests.')
    store=SceneStore(root)
    scene=store.get(body['scene_id'])
    if store.library.for_revision(scene['id'])['trashed']:
        raise ValueError('Restore this scene file before launching a new run.')
    robots,files=[],{}
    for obj in scene['objects']:
        asset=scene['assets'][obj['asset_id']]
        if body['engine'] not in asset['engines']:
            raise ValueError(f"{asset['label']} is unavailable in this engine")
        if asset['kind']=='robot':
            if obj['scale'] != [1,1,1]:
                raise ValueError('RoArm articulation requires unit scale')
            robots.append(obj['id'])
        if asset['kind']=='usd' and obj['asset_id'] not in files:
            # Authored-scene resources are mounted at their resolved host paths.
            # Re-resolve the exact content-addressed package at admission and execution.
            files[obj['asset_id']]=str(store.usd_path(asset).resolve().relative_to(root.resolve()))
    selected=body.get('robot_id')
    if selected is not None and selected not in robots:
        raise ValueError('Select an articulated robot placed in this scene')
    if body['mode']=='policy' and not selected:
        raise ValueError('Select a placed RoArm to test the policy.')
    if body['mode'] in ('demonstrate', 'control', 'method') and not selected:
        if not robots:
            raise ValueError('Add a robot to record a demonstration')
        selected=robots[0]
    settings=read(source/'scene-runtime.json')
    if (settings.get('schema_version')!=1 or settings['fps']<1 or settings['physics_hz']<settings['fps'] or
        settings['physics_hz']%settings['fps'] or
        settings['demo_frames']<3 or settings['preview_frames']<1 or
        len(set(e['seed'] for e in settings['episodes']))!=len(settings['episodes']) or
        len(set(e['id'] for e in settings['episodes']))!=len(settings['episodes']) or
        set(e['split'] for e in settings['episodes'])!={'train','validation'} or
        not all(re.fullmatch(r'episode_[0-9]+',e['id']) for e in settings['episodes'])):
        raise ValueError('Invalid authored-scene runtime configuration')
    if body['mode'] == 'preview' and ('task_id' in body or 'target_id' in body):
        raise ValueError('Physics previews have no manipulation task.')
    if 'task_id' in body:
        settings['task_id'] = body['task_id']
    target_id = None
    if body['mode'] in ('policy', 'demonstrate', 'control', 'method'):
        task = configured_task(settings)
        if body['mode'] in ('control', 'method') and task is not GraspYellowCube:
            raise ValueError('The open-jaw control and method runs require the yellow cube grasp task.')
        if task is GraspYellowCube:
            cubes = [obj['id'] for obj in scene['objects'] if obj['asset_id'] == 'cube']
            target_id = body.get('target_id', cubes[0] if len(cubes) == 1 else None)
            if target_id not in cubes:
                raise ValueError('Select one yellow cube instance for the grasp task.')
        elif 'target_id' in body:
            raise ValueError('The selected task does not use a target object.')
    cleanup=settings['container_cleanup']
    if not all(type(cleanup.get(k)) in (int,float) and math.isfinite(cleanup[k]) and cleanup[k]>0
               for k in ('command_timeout_s','retry_delay_s')):
        raise ValueError('Invalid container cleanup configuration')
    grasp = read(source/'grasp.json')
    # Saved revisions with robot home data reproduce the editor pose even if
    # the default in a later experiment profile changes. Legacy scenes use the installed default.
    homes = [a['home_joints_rad'] for a in scene['assets'].values() if a['kind']=='robot' and 'home_joints_rad' in a]
    if homes:
        if len(homes[0]) != 6 or not all(math.isfinite(v) for v in homes[0]) or any(h!=homes[0] for h in homes):
            raise ValueError('Invalid or incompatible home pose for the RoArm model')
        grasp['scene']['home_arm_rad'] = homes[0][:5]
        grasp['motion']['open_jaw_rad'] = homes[0][5]
    if target_id is not None:
        from .grasp_evidence import configure
        configure(settings, grasp, body['engine'])
    if 'station_budget' in body:
        if body['station_budget'] is not True or body['mode'] != 'policy':
            raise ValueError("Station budgets require a policy evaluation.")
        from dozo.hardware.deployment.transfer import profile
        limits = profile()
        settings["station_budget"] = limits
        policy = settings["policy"]
        for key in ("max_translation_m", "max_rotation_rad", "max_joint_step_rad"):
            policy[key] = min(policy[key], limits[key])
        policy["steps"] = min(policy["steps"], limits["max_steps"])
        policy["response_timeout_s"] = min(policy["response_timeout_s"], limits["max_observation_age_s"], limits["model_timeout_s"])
        # Each control interval must include the commissioned minimum motion duration.
        settings["fps"] = max((hz for hz in range(1, settings["fps"] + 1)
                               if settings["physics_hz"] % hz == 0 and 1 / hz >= limits["min_motion_time_s"]), default=0)
        if not settings["fps"]:
            raise ValueError("The configured physics clock cannot represent the station motion interval.")
    if body['mode']=='policy':
        policy = settings['policy']
        if (type(policy['steps']) is not int or not 1 <= policy['steps'] <= 256 or
                not all(isinstance(v,(int,float)) and math.isfinite(v) and v>0 for k,v in policy.items() if k != 'scored_instruction') or
                policy['response_timeout_s'] > policy['timeout_s']):
            raise ValueError('Invalid closed-loop policy configuration.')
    from .reconstruction_mesh import geometry
    optics = {key:geometry(store, scene, key) for key in scene.get('reconstructed', {})}
    binding = {}
    if adapter_run:
        from .adapter_binding import pin
        binding["adapter_pair"] = pin(root, workspace, body["adapter_pair"], scene)
    return {'schema_version':1,**binding,**({'reconstructed_meshes':optics} if optics else {}),'scene':scene,'engine':body['engine'],'mode':body['mode'],'robot_id':selected,
            'settings':settings,'grasp':grasp,'usd_files':files, **({'target_id':target_id} if target_id is not None else {})}


def launch(root,body,gpu_status,*,on_create=None,sealed_store=None, world_binding=None,capture_camera=None,
           workspace="legacy", actor=None, development_store=None, template=None):
    from dozo.core.submissions import submit
    body = dict(body)
    key = body.pop("request_id", None)
    fingerprint = [body, world_binding, capture_camera, sealed_store is not None]
    if template:
        fingerprint.append(template[0])
    return submit(root, "scene-run-", workspace, actor, key, fingerprint,
                  lambda i: run_folder(root, i), status,
                  lambda i: _launch(root, body, gpu_status, on_create, sealed_store, world_binding, capture_camera, i, development_store, template, workspace))


def _launch(root,body,gpu_status,on_create,sealed_store,world_binding,capture_camera,identity,development_store=None,template=None,workspace="legacy"):
    choice = body.pop("matrix_cell", None)
    if choice is not None and sealed_store is None:
        raise ValueError("Matrix cells require a prospectively sealed world-bound run.")
    plan=plan_run(root,body,workspace=workspace)
    if template:
        revision, saved = template
        if plan.get("adapter_pair") != saved.get("adapter_pair"):
            raise ConfigChanged("The registered adapters differ from the saved task template.")
        plan.update(template_revision=revision, settings=saved["settings"], grasp=saved["grasp"])
        if saved["goal"] is not None:
            plan["position_goal"] = saved["goal"]
    if world_binding:
        plan["world_binding"] = world_binding
        if capture_camera is not None:
            plan["capture_camera"] = capture_camera
    if plan['mode'] == 'method':
        if 'capture_camera' not in plan:
            raise ValueError('A method run requires a transfer world with a calibrated camera.')
        if choice is not None:
            raise ValueError("Matrix cells require a checkpoint policy.")
        if (development_store is None) == (sealed_store is None):
            raise ValueError("Record a method trial as development or sealed evaluation.")
        from .method_target import identity as method_identity
        plan['method'] = method_identity(body['method'])
    with ExitStack() as stack:
        (root/'logs').mkdir(parents=True,exist_ok=True)
        if plan['mode']=='policy':
            from dozo.scenes.policy_registry import pin
            from dozo.training import vla_runs
            from dozo.training.checkpoints import vla_guard
            parent = vla_runs.run_path(root,body['checkpoint_id'])
            if not (parent/'job.json').is_file():
                raise KeyError('Checkpoint not found')
            stack.enter_context(vla_guard(parent))
            plan['checkpoint'] = pin(root,body['checkpoint_id'],body['checkpoint_digest'])
            if plan['checkpoint']['task_id'] != plan['settings']['task_id']:
                raise ValueError('The checkpoint was trained for a different Scene Studio task.')
            profile = vla_runs.catalog()[0]
            plan['policy_runtime'] = {'python':profile['python'],'gpu_index':profile['gpu_index']}
        if sealed_store is not None:
            from .sealed_evaluation import reserve, validate
            family = sealed_store.get(plan['world_binding']['family_id'])
            if choice is not None:
                from .evaluation_matrix import bind_cell
                bind_cell(family, plan, choice)
            layout = validate(root, family, plan)
            plan['sealed_evaluation'] = {'protocol': 'paired-world-v1' if choice is not None else 'prospective-world-v1', 'layout_sha256': layout}
        # EGL device enumeration is driver-specific. Until it is mapped to a CUDA UUID,
        # reserve the whole host for EGL; OSMesa explicitly renders on the CPU.
        renderer = "isaac" if plan["engine"] == "isaac" else os.environ.get("MUJOCO_GL", "egl").lower()
        cpu_render = plan["engine"] == "mujoco" and renderer == "osmesa"
        requires_gpu = not cpu_render or plan["mode"] == "policy"
        index = read(CONFIG_DIR / "simulation/workbench.json")["execution"]["gpu_index"]
        cards = gpu_devices.inventory(refresh=True) if requires_gpu else []
        card = next((c for c in cards if c["index"] == index), None)
        if card and not card["ready"]:
            raise ConfigChanged("The selected scene GPU is in use.")
        uuids = None
        if not requires_gpu:
            uuids = []
        elif card and (renderer == "isaac" or cpu_render):
            uuids = [card["uuid"]]
        gpu_fds = stack.enter_context(gpu_devices.reservation(root, uuids))
        if requires_gpu:
            health = gpu_status(refresh=True)
            if not health["ready"]:
                raise ConfigChanged(health["message"])
        plan["resources"] = {"renderer": renderer, "policy_device": ("cuda" if plan["mode"] == "policy" else None),
                             "gpu_uuids": uuids, "exclusive_host_gpu": uuids is None}
        if card and plan["mode"] == "policy":
            plan["policy_runtime"]["gpu_uuid"] = card["uuid"]
        wheel_fds = ()
        if plan["mode"] == "adapter":
            from .adapter_binding import reserve_wheels
            wheel_fds = reserve_wheels(root, workspace, plan["adapter_pair"], stack)
        identity=identity or 'scene-run-'+uuid.uuid4().hex
        if on_create is not None:
            on_create(identity)
        folder=run_folder(root,identity)
        folder.mkdir(parents=True)
        owner=stack.enter_context((folder/'owner.lock').open('a'))
        fcntl.flock(owner,fcntl.LOCK_EX)
        write(folder/'plan.json',plan)
        now=time.time()
        job={'id':identity,'scene_id':plan['scene']['id'],'scene_revision':plan['scene']['id'][6:],
             'engine':plan['engine'],'mode':plan['mode'],'robot_id':plan['robot_id'],
             'state':'starting','stage':'Starting simulator','progress':0,
             'plan_digest':digest(plan),'created_at':now,'updated_at':now,'error':None,
             'demonstrations_sha256':None,'report_sha256':None}
        if plan['mode']=='adapter':
            job["adapter_versions"] = {role: {k: plan["adapter_pair"][role][k] for k in ("id", "version", "digest")}
                                       for role in ("controller", "scorer")}
        if template:
            job["template_revision"] = template[0]
        if world_binding:
            job["world_binding"] = world_binding
        if plan['mode'] in ('demonstrate', 'policy', 'control', 'method'):
            task = configured_task(plan['settings'])
            job.update(task_id=task.id, instruction=task.instruction)
        if plan['mode']=='policy':
            model=plan['checkpoint']
            job.update(checkpoint_id=model['id'],checkpoint_digest=model['digest'],metrics=None)
        if plan['mode']=='method':
            job.update(method_id=plan['method']['id'],method_digest=plan['method']['digest'],metrics=None)
        if sealed_store is not None:
            job['evaluation_protocol'] = plan['sealed_evaluation']['protocol']
        write(folder/'job.json',job)
        if development_store is not None or sealed_store is not None:
            try:
                if development_store is not None:
                    family = development_store.get(world_binding["family_id"])
                    from .sealed_evaluation import trial_receipt
                    event = trial_receipt(plan, job)
                    development_store.bind(family["id"], "development_started", event, family["revision"])
                else:
                    reserve(sealed_store, family, plan, job)
            except Exception as exc:
                job.update(state='failed', stage='Reservation rejected', updated_at=time.time(), error=str(exc))
                write(folder/'job.json',job)
                raise
        output=stack.enter_context((folder/'runtime.log').open('ab'))
        fds = (*gpu_fds, *wheel_fds, owner.fileno())
        env = {**os.environ, 'DOZO_SCENE_RUN_ID': identity, 'DOZO_SCENE_ROOT': str(root.resolve())}
        if renderer == "isaac" and uuids:
            env["DOZO_GPU_UUID"] = uuids[0]
        try:
            child=subprocess.Popen([sys.executable,'-m','dozo.scenes.process_guard',str(root),identity,
                                    *map(str, fds)],
                                   cwd=PACKAGE,stdout=output,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL,
                                   start_new_session=True,pass_fds=fds, env=env)
        except OSError as e:
            job.update(state='failed',stage='Failed',updated_at=time.time(),error=str(e))
            write(folder/'job.json',job)
            raise
        threading.Thread(target=child.wait,daemon=True).start()
    return status(folder)


def finish(folder,plan):
    report=read(folder/'report.json')
    if report['scene_id']!=plan['scene']['id'] or report['engine']!=plan['engine'] or report['mode']!=plan['mode']:
        raise IntegrityError('Native report differs from the admitted plan')
    for name in ('frame.jpg','replay.mp4','trace.jsonl'):
        if not (folder/name).is_file() or not (folder/name).stat().st_size:
            raise IntegrityError('Native worker failed to finalize '+name)
    if plan['mode']=='policy':
        model=plan['checkpoint']
        expected=plan['settings']['policy']['steps']
        if report.get('checkpoint')!=model or report.get('frames')!=expected+1:
            raise IntegrityError('Rollout report differs from its admitted checkpoint or horizon.')
        if set(report.get('artifacts',{}))!={'trace.jsonl','rollout.npz','replay.mp4'}:
            raise IntegrityError('Missing policy artifacts.')
        for name,expected_sha in report['artifacts'].items():
            path=folder/name
            if path.is_symlink() or not path.is_file() or file_digest(path)!=expected_sha:
                raise IntegrityError('Policy artifact changed: '+name)
        with (folder/'trace.jsonl').open() as trace:
            rows=[json.loads(line) for line in trace]
        if (len(rows)!=expected or any(r.get('step')!=i or r.get('checkpoint_id')!=model['id'] for i,r in enumerate(rows))
                or report['metrics']!=rows[-1]['metrics'] or report['metrics']['policy_steps']!=expected):
            raise IntegrityError('Policy trace does not match the reported results.')
        # The policy's host process recorded these responses independently of
        # the native renderer. Verify the actual model input and all decoder
        # outputs before accepting the simulated trajectory as a checkpoint test.
        mailbox=folder/'policy-exchange'
        for i,row in enumerate(rows):
            response=read(mailbox/f'{i}.json')
            if (response.get('step')!=i or any(row.get(k)!=response.get(k) for k in
                    ('rgb_sha256','pixels_sha256','action','normalized','token_ids','inference_ms')) or
                    len(response.get('token_ids',[]))!=7 or len(response.get('action',[]))!=7 or
                    response['rgb_sha256']!=file_digest(mailbox/f'{i}.png')):
                raise IntegrityError('Native step does not match its verified policy prediction.')
        # Use the admitted numerical environment: the HTTP host need not install
        # NumPy/SciPy. Check archived RGB against the inference receipts, rebuild
        # all measured deltas/metrics, and decode the replay before retiring IPC.
        check=subprocess.run([plan['policy_runtime']['python'],'-m','dozo.scenes.policy_artifacts',str(folder)],
                             cwd=PACKAGE,stdin=subprocess.DEVNULL,capture_output=True,text=True,
                             timeout=plan['settings']['policy']['response_timeout_s'])
        if check.returncode:
            raise IntegrityError('Invalid policy archive or replay: '+check.stderr.strip()[-1600:])
        return None
    if plan['mode']=='adapter':
        from .adapter_binding import verify
        verify(folder, plan, report)
        return None
    if plan['mode'] in ('control', 'method'):
        from .grasp_evidence import verify_control
        try:
            verify_control(folder, plan, report)
        except (ValueError, TypeError, KeyError, IndexError) as exc:
            raise IntegrityError(f'Invalid native grasp evidence: {exc}') from exc
        return None
    if plan['mode']=='preview':
        return None
    demonstrations=read(folder/'demonstrations.json')
    try:
        task = configured_task(plan['settings'])
        if recorded_task(demonstrations) is not task or report.get('task_id') != task.id:
            raise ValueError('Native task differs from the admitted task.')
    except ValueError as exc:
        raise IntegrityError('Invalid native demonstrations task binding: ' + str(exc)) from exc
    eps=demonstrations['episodes']
    expected=plan['settings']['episodes']
    if (demonstrations.get('scene_id')!=report['scene_id'] or demonstrations.get('scene_revision')!=report['scene_id'][6:]
            or demonstrations.get('action_schema')!=ACTION_SCHEMA
            or len(eps)!=len(expected) or sum(e['frames'] for e in eps)!=report['frames']):
        raise IntegrityError('Native demonstrations differ from their plan or report')
    for e,seed in zip(eps,expected):
        if (any(e[k]!=seed[k] for k in ('id','seed','split')) or e['file']!='episodes/'+seed['id']+'.npz' or
            (task is not GraspYellowCube and not task.score(e['left_excursion_m'], e['return_error_m'], True, plan['settings']['policy'])) or
            not math.isfinite(e['tcp_path_length_m']) or e['tcp_path_length_m']<plan['settings']['min_observed_travel_m'] or
            file_digest(folder/e['file'])!=e['sha256']):
            raise IntegrityError('Native episode failed verification')
    from .demo_artifacts import verify
    try:
        rescored = verify(folder, plan, demonstrations)
    except (ValueError, KeyError, TypeError, IndexError) as exc:
        raise IntegrityError(f"Invalid measured demonstration trace: {exc}") from exc
    if not all(e['task_success'] is True for e in rescored['episodes']):
        raise IntegrityError("The recorded native poses do not satisfy the demonstration task.")
    return file_digest(folder/'demonstrations.json')


def worker(root,identity,leases):
    from dozo.scenes import SceneStore
    folder=run_folder(root,identity)
    job=read(folder/'job.json')
    try:
        plan=read(folder/'plan.json')
        if digest(plan)!=job['plan_digest']:
            raise IntegrityError('Saved scene plan failed its digest check')
        store=SceneStore(root)
        if store.get(job['scene_id'])!=plan['scene']:
            raise IntegrityError('Scene differs from the saved run plan')
        for asset_id,relative in plan['usd_files'].items():
            if store.usd_path(plan['scene']['assets'][asset_id]).resolve()!=(root/relative).resolve():
                raise IntegrityError('Cached USD path changed')
        job.update(state='running',stage='Loading '+plan['engine'],updated_at=time.time())
        write(folder/'job.json',job)
        inner=root.resolve()
        cmd=([root/'bin/dozo-container',inner/'deploy/isaac/authored_scene.py',inner/folder.relative_to(root)]
             if plan['engine']=='isaac' else [root/'.mujoco-venv/bin/python',root/'mujoco/authored_scene.py',folder])
        with ExitStack() as processes:
            timeout=plan['settings']['preview_safety_timeout_s']
            if plan['mode']=='policy':
                from dozo.scenes.policy_ipc import inference_process
                processes.enter_context(inference_process(root,folder,plan,PACKAGE,leases))
                timeout=plan['settings']['policy']['timeout_s']
            if plan['mode']=='method':
                from dozo.scenes.method_target import inference_process as selector
                processes.enter_context(selector(root,folder,plan,PACKAGE))
                timeout+=plan['method']['policy']['episode_wall_time_s']
            try:
                subprocess.run(cmd,check=True,stdin=subprocess.DEVNULL,timeout=timeout,pass_fds=leases)
            except subprocess.SubprocessError:
                if plan['engine']=='isaac':
                    # A failed Docker client can leave its named container running.
                    (folder/'container-cleanup-required').touch(exist_ok=True)
                raise
        if digest(read(folder/'plan.json'))!=job['plan_digest']:
            raise IntegrityError('Saved scene plan changed during execution.')
        demo=finish(folder,plan)
        sealed=sealed_outputs(folder,job['engine'])
        if plan['mode']=='adapter':
            job['adapter_result'] = read(folder/'report.json')['result']
        if "position_goal" in plan:
            from .templates import evaluate
            job["goal_result"] = evaluate(plan["position_goal"], read(folder/"report.json")["object_state_final"])
        if plan['mode'] in ('control', 'method'):
            job['metrics'] = read(folder/'report.json')['metrics']
        if plan['mode']=='policy':
            report=read(folder/'report.json')
            job.update(metrics=report['metrics'],policy_data_sha256=report['artifacts']['rollout.npz'],
                       trace_sha256=report['artifacts']['trace.jsonl'],replay_sha256=report['artifacts']['replay.mp4'])
            # RGB is now stored losslessly in rollout.npz and replies in the
            # hash-verified trace. Remove only the private transport duplicates.
            exchange=folder/'policy-exchange'
            for i in range(plan['settings']['policy']['steps']):
                for suffix in ('png','json'):
                    (exchange/f'{i}.{suffix}').unlink(missing_ok=True)
        job.update(state='completed',stage='Completed',progress=1.,demonstrations_sha256=demo,
                   report_sha256=sealed['report'],artifact_sha256=sealed)
    except Exception as exc:
        job.update(state='failed',stage='Failed',error=str(exc))
        import traceback
        traceback.print_exc()
    finally:
        job['updated_at']=time.time()
        write(folder/'job.json',job)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root',type=Path)
    parser.add_argument('id')
    parser.add_argument('--leases',nargs='+',type=int,required=True)
    args=parser.parse_args()
    worker(args.root,args.id,tuple(args.leases))
