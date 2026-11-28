# Learning from failed grasp replays

## From failure to a frozen skill

Use a frozen reference scene with a RoArm-M3, supported yellow cuboid and stationary RGB camera. The reference, end-effector and native score are independent of the learned policy. Each demonstration records the initial RGB feature vector and a sequence of six absolute joint targets. A CUDA-fitted regression predicts the entire trajectory from the initial observed target centroid and base joint. MuJoCo's native joint servos track those targets. The policy is specialized to a stationary yellow target under a similar camera view. A moving target or strongly occluded color cue needs another observation policy.

The default study starts with three demonstrations from the same layout and separate arm resets. The baseline performs eight development rollouts. A vision-language agent sees selected RGB frames from the actual failed replays, plus measured lift and contact. It ranks failed layouts for new expert demonstrations and records a diagnosis and a reusable instruction. The learner adds seven corrective demonstrations around agent-selected failures. An independent control model adds the same number of ordinary seeded demonstrations. If all development rollouts pass, the study records that no corrections were needed. The agent receives no sealed layout image.

The expert reads native object state to produce demonstration labels. The learned policy receives neither native target coordinates nor the inverse kinematics solver at inference. This method collects new expert episodes near failed training-side layouts. Full within-episode DAgger state relabeling and ACT/Diffusion Policy are separate training methods.

## Running a study

Prepare a new private directory with a native MuJoCo Scene Studio grasp plan saved as `reference-plan.json`. Copy the shipped `configs/robot_learning/policies/agentic_robotics/world_learning/world-learning.json` to that directory. Use the installed native runtime and the configured, logged-in Codex CLI. Development sends failed simulator frames to the configured model provider. The simulator and fitting process use the research GPU lease. The trained artifacts contain numeric parameters and can be read with NumPy without pickle.

`commitment.json` pins the reference, settings and separate split seeds before training. `freeze.json` pins the models after development. Each held-out partition can be started once; interrupted reservations remain visible. Use a separate study ID for another run. `results.json` lists trial scores, checkpoint identities, engine version and checksums for the native replays and traces. Report distinct layouts, resets per layout, and each control's results separately.

## Apply a saved skill

The `integrated` stage accepts `--external-plans FILE` produced from the committed transfer seeds by `dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_integration.sealed_cousins`. It binds the accepted camera reconstruction, physical fit and actual materialized native cousins. It applies the same checkpoints to the new family and scores the entire extended hold. To reuse a qualified frozen skill on one operator-selected simulated scene, provide a native plan and a new result directory.

## Study settings

| Parameter | Meaning and default example |
|---|---|
| `schema`, `task`, `engine` | Versioned study, yellow-cube grasp and MuJoCo backend. |
| `seed` | Deterministically derives independent layout IDs and reset streams. Change 261132 to start a different study. |
| `base_examples`, `development_layouts`, `corrective_examples` | Number of initial native demonstrations, unsealed diagnostic layouts, and maximum corrective demonstrations. Defaults 3, 8 and 7. |
| `heldout_layouts`, `integrated_layouts`, `repetitions` | Primary and transfer holdouts and paired resets per layout. Defaults 8, 6 and 2. Two resets on one pose remain one distinct layout. |
| `base_radius_m`, `radius_m` | Independent maximal X and Y offsets about the starting cube. The default baseline uses [0,0] m. Development and ordinary evaluation cover ±12 mm on X and ±23 mm on Y. |
| `corrective_jitter_m` | Bounded local displacement (1 mm) for reacquiring expert labels near a selected failure. |
| `image_size_px`, `replay_stride` | Rendered width and height (320×240); every second control frame is written to the video. Physical contacts are recorded at every integration step. |
| `feature_ridge` | Ridge regularization, 0.015, on standardized input coefficients. The intercept is unpenalized. |
| `skill_minimum_dev_success_fraction` | Minimum development success fraction (0.75) for marking the resulting skill eligible for standalone reuse. Sealed test performance is reported separately. |
| `extended_hold_s` | Additional hold duration in reconstructed-family and standalone reuse trials, 0.5 s beyond the nominal one-second hold. |

World transfer adapts the separation of development evidence, reviewed skills, model freezing and sealed evaluation from Real2Worlds2Real. [Borrowed policy station](https://github.com/real2worlds2real/real2worlds2real/tree/b329d852320776aadfd41ad806c0f7075c2d2f7f/policy_development)

## Commands on the research host

```bash
research=/opt/dozo/current
study=/path/to/new/study
export PYTHONPATH="$research/runtime"
native="$research/.mujoco-venv/bin/python"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign commit "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign develop "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign heldout "$study" --root "$research"
```

```bash
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign reuse "$study" --root "$research" \
  --reuse-plan /path/to/new-scene-plan.json --reuse-output /path/to/new-reuse-trial --reuse-seed 31
```
