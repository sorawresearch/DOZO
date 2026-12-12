"""Read or launch native runs of an immutable authored scene."""
import json
from tempfile import TemporaryFile
from urllib.parse import urlsplit

from dozo.data.integrity import IntegrityError, verified_copy
from dozo.data.native import open_native
from dozo.core.research_config import ConfigChanged, research_config
from dozo.simulation.protocols import digest
from dozo.scenes import runtime
from dozo.scenes.library import FileConflict
from dozo.scenes.tasks import GraspYellowCube
from workbench_http import send_file
from workspace_scope import native_publication


def serve_scene_runs(handler,path,writing=False,body=None,template=None):
    root=handler.server.launch_root
    bits=urlsplit(path).path.rstrip('/').split('/')[4:]
    try:
        if writing:
            if bits or handler.command!='POST':
                return handler.json_reply(404,{'error':'Unknown scene operation'})
            options = {"template": template} if template else {}
            sealed = body.pop("sealed_evaluation", False)
            if type(sealed) is not bool or (sealed and (body.get("mode") not in ("policy", "method") or
                                                        not body.get("family_id") or not body.get("world_id"))):
                raise ValueError("Only a world-bound policy or method run can be prospectively sealed.")
            if "family_id" in body or "world_id" in body:
                if body.get("mode") == "adapter":
                    raise ValueError("Workspace adapter tasks run on an authored scene.")
                from dozo.scenes.worlds import WorldStore, selected_scene
                from dozo.scenes.world_camera import camera_spec
                from dozo.scenes import SceneStore
                scope = getattr(handler, "resource_scope", None)
                if scope is None:
                    raise PermissionError("Select an authenticated research workspace.")
                store = WorldStore(root, scope.workspace)
                family = store.get(body.pop("family_id", None))
                world_id = body.pop("world_id", None)
                scope.require("scene", family["scene_id"])
                if selected_scene(family, world_id) != body.get("scene_id"):
                    raise ValueError("The requested scene differs from the selected transfer world.")
                if body["mode"] != "preview":
                    roles = ("task_id", "robot_id", "target_id") if family["task_id"] == GraspYellowCube.id else ("task_id", "robot_id")
                    for key in roles:
                        if body.get(key, family[key]) != family[key]:
                            raise ValueError("The requested task or object differs from the transfer world.")
                        body[key] = family[key]
                scene = SceneStore(root).get(body["scene_id"])
                options = {"world_binding": {"family_id": family["id"], "world_id": world_id},
                           "capture_camera": camera_spec(family, scene)}
                if sealed:
                    options["sealed_store"] = store
                elif body["mode"] in ("policy", "method"):
                    options["development_store"] = store
            scope = getattr(handler, "resource_scope", None)
            with native_publication(handler, "scene-run") as reserve:
                job = runtime.launch(root,body,handler.gpu_status,**options,on_create=reserve,
                                     workspace=scope.workspace if scope else "legacy", actor=scope.user if scope else None)
            if scope:
                scope.require("scene-run", job["id"])
            return handler.json_reply(202,job)
        if not bits:
            scope = getattr(handler, "resource_scope", None)
            include = (lambda key: scope.visible("scene-run", key)) if scope else None
            return handler.json_reply(200, {'runs': runtime.list_runs(root, include)})
        folder=runtime.run_folder(root,bits[0])
        if not (folder/'job.json').is_file():
            raise KeyError
        job=runtime.status(folder)
        if len(bits)==1:
            return handler.json_reply(200,{**job,'episodes':runtime.episode_links(folder,job)})
        if len(bits)==4 and bits[1:3]==['files','episodes']:
            path, expected = runtime.episode_file(folder, job, bits[3])
            with verified_copy(path, expected, research_config().api) as stream:
                return send_file(handler, path, mime='application/octet-stream', verified_stream=stream,
                                 allow_ranges=True)
        if len(bits)!=3 or bits[1]!='files':
            raise KeyError
        name=bits[2]
        key=next((key for key,filename in runtime.OUTPUTS.items() if filename==name),None)
        if job.get('native_scene') and name==job['native_scene'].rsplit('/',1)[-1]:
            key='native_scene'
        if not key or not job.get(key):
            raise KeyError
        path = folder / name
        mime = 'text/plain; charset=utf-8' if key in ('log', 'policy_log', 'trace') else None
        expected = job.get(key + '_sha256') or job.get('artifact_sha256', {}).get(key)
        if expected:
            # Serve the same bytes we validated, including for Range and HEAD requests.
            with verified_copy(path, expected, research_config().api) as stream:
                return send_file(handler, path, mime=mime, verified_stream=stream, allow_ranges=key=='policy_data')
        if key == 'plan':
            # Existing and active runs pin canonical JSON rather than the file encoding.
            try:
                with open_native(path) as source:
                    raw = source.read()
                actual = digest(json.loads(raw))
            except (OSError, ValueError, RecursionError) as exc:
                raise IntegrityError('Archived scene plan is missing or unreadable') from exc
            if actual != job['plan_digest']:
                raise IntegrityError('Archived scene plan changed')
            with TemporaryFile() as snapshot:
                snapshot.write(raw)
                snapshot.seek(0)
                return send_file(handler, path, verified_stream=snapshot)
        if path.is_symlink():
            raise KeyError
        return send_file(handler, path, mime=mime, allow_ranges=key=='policy_data')
    except PermissionError:
        return handler.json_reply(403,{'error':'Active workspace editor access is required.'})
    except (KeyError,FileNotFoundError):
        return handler.json_reply(404,{'error':'Unknown scene run, file, or scene'})
    except (ConfigChanged,IntegrityError,FileConflict) as exc:
        return handler.json_reply(409,{'error':str(exc)})
    except (ValueError,TypeError) as exc:
        return handler.json_reply(400,{'error':str(exc)})
    except OSError as exc:
        return handler.json_reply(503,{'error':'Native simulation unavailable: '+str(exc)})
