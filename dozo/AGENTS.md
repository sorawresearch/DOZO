# Shared research and storage code

Read the [root guide](../AGENTS.md) for the host roles and public module entry points. This package owns the scientific contracts, durable catalogs and shared simulation lifecycle. The three [robot-learning interfaces](robot_learning) own their policies, predictors and model-specific training code. The gateway and workbench consume the shared contracts.

## Pick the right extension point

| Change | Start with | Verify |
| --- | --- | --- |
| A leaderboard | [model_arena](model_arena) | Exercise the source parser, evidence import, scoped overview and persisted snapshot. |
| An assistant turn | [assistant](assistant), [model worker](assistant/runtime) | Follow the [tool and SDK extension guide](../CONTRIBUTING.md#extend-the-research-assistant). Keep the Node dependency lock with the worker. Run its built bundle against the Python tool protocol. |
| A physical rollout | [hardware deployment](hardware/deployment), [robot drivers](robot_learning/robots) | Stage the station in isolation. Exercise the protocol with recorded inputs and an inert driver. |
| A data channel | [data](data), [joint-control schema](data/joint_control.py) | Align samples by episode and native step. Check units, missing frames, source digest and held-out episode separation. |
| A simulation task or scene policy | [scene capture](scenes/capture.py), [policy eligibility](scenes/policy_registry.py), [rollout scoring](scenes/policy_rollout.py) | Trace generator, label, action mapping, evaluator and replay as one contract. Test a negative control. A new instruction alone does not implement a task. |
| A training recipe | [registered recipes](training/recipes.py), [queue](training/queue.py), [VLA supervisor](training/vla_runs.py) | Follow normal admission, monitor progress, load the sealed checkpoint and predict on held-out inputs. Include cancel/retry and dependency checks if changing lifecycle logic. |
| A standalone method | [inference runtimes](integrations/adapters.py), [catalog](integrations/catalog.py), [adapter examples](../examples/adapters) | Pin the reviewed runtime version and test shape, dtype, feature order, frame and units through registration and prediction. A runnable method in the Scene editor also needs a compatible scene binding. |
| A model or dataset import | [Hub provider](hub/provider.py), [import store](hub/imports.py), [worker](hub/worker.py) | Track workspace, resolved commit, selected paths, sizes and digests. Exercise repeated import, cancellation and readback. Treat downloaded files as data. |

## Preserve what a measurement means

For a scene demonstration, take the RGB observation before its control interval. Pair it with the measured TCP delta in world coordinates and the recorded jaw label. The existing example yields `uint8[T,H,W,3]` and `float32[T,7]`. Document the TCP frame and the gripper convention when adding a mapping. The native dual-arm channel pairs a measured state `[14]`, an applied target `[14]` and the next measured state `[14]`. Each arm contributes six angles and a gripper value. [Scene action computation](scenes/capture.py#L31) · [Native channel](data/joint_control.py#L10)

Keep calibration, learned normalization and action conventions attached to the artifact that defines them. Use a held-out episode when measuring task quality. Compare native success separately from a training loss, inferred action or the existence of an MP4. Give a cancelled or budget-limited job its actual termination reason.

## Keep study execution reproducible

- Add runtime files to [staging](../scripts/stage_modules.py) and exercise the registered entry point from outside the checkout. See [studies](../docs/studies.en.md) for runtime prerequisites. Score held-out trajectories after the initialization prefix. Keep the later samples unavailable to the initializer.

## Preserve persistent state

Use [core.records](core/records.py) for file digests and atomic JSON publication. Keep a reservation until its native record is durable, or record the failed publication for recovery. A log reader should preserve valid events around an incomplete line. Use the existing store's transaction, immutable file publication, revision or lease mechanism. Capture a dependency before admitting work and verify the pinned artifact when consuming it. Account for an older record missing a field, a stale editor, a retry after partial work and a parent checkpoint referenced by a child when the operation touches these cases. Store tags, favorites, trash state and purge receipts through the [checkpoint API implementation](training/checkpoints.py).

From the repository root, `python3 -m unittest discover -s tests` runs the shared domain suite. For example, `python3 -m unittest discover -s tests -p 'test_scene_training.py'` exercises the scene-to-training handoff. For an externally visible contract change also exercise its HTTP handler and browser or CLI caller. Use the [research configuration reference](../docs/research-config.en.md) and [data manual](../docs/data-training.en.md) to update operator-facing contracts in both languages.
