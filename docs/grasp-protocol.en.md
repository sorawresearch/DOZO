# Yellow-cube grasp protocol

[Grasp configuration](../configs/simulation/grasp.json) · [Chinese guide](grasp-protocol.zh-CN.md)

Both engines load one versioned experiment description. A web launch freezes it in the launch plan at submission. A directly invoked simulator reads the file beside the installed simulation workbench settings. Set `DOZO_GRASP_CONFIG` to an archived launch plan or a complete protocol JSON to replay a particular revision. The simulator validates the entire protocol and writes `grasp-config.json` in the new run directory before initializing physics. Its canonical SHA-256 appears as `grasp_config_revision` in the native result. Archive comparisons group trials by this revision. Historical trials without a recorded protocol appear in a separate group.

The values below are the original grasp setup. Lengths are metres unless marked mm. Array order matters.

| Shared fields | Default and purpose |
| --- | --- |
| `schema_version`, `localizer_timeout_s` | Format 1. Allow 180 wall-clock seconds for the separate single-image target-selection process. The agentic policy has its own model budget. |
| `scene.image_size_px`, `scene.overhead_position_m` | Images are [640,480] pixels in width–height order. The downward-looking camera is at world XYZ [0.21,0,0.62]. Rendering and pixel-to-table projection use the same camera. H.264 requires even dimensions. |
| `scene.cube_edge_m`, `scene.cube_mass_kg`, `scene.blue_xy_m` | Both cubes have 0.020 m edges and 0.009 kg mass. Blue starts at XY [0.29,−0.067]. The nominal yellow top face for pixel projection is one edge above the table. |
| `scene.home_arm_rad`, `motion.open_jaw_rad` | Five arm angles [−0.72,0.30,1.45,1.25,−1.57] plus a jaw angle of 0.75 rad define the six-joint home pose. The open-jaw control keeps the latter angle throughout the attempted grasp. |
| `motion.approach_z_m`, `grasp_z_m`, `lift_z_m`, `hold_seconds` | Tool-centre heights are 0.100, 0.011 and 0.103 m. Hold the final pose for 1.0 simulated second and measure every physics step. |
| `motion.ik_axis_weights`, `ik_position_tolerance_m`, `ik_axis_tolerance` | Orientation residuals for tool Z and X axes have weights [0.12,0.05]. Accept a fit with position residual norm ≤0.002 m and maximum absolute weighted orientation residual ≤0.003. |
| `evaluation.min_lift_mm`, `min_bilateral_fraction`, `max_table_contact_steps` | During hold, minimum lift above the settled height must be ≥50 mm, both pads must contact the cube on ≥0.95 of native steps, and table contact is allowed for 0 steps. The physics evidence retains the underlying measurements. |

| Engine fields | Isaac Sim | MuJoCo |
| --- | --- | --- |
| `physics_hz`, `render_fps`, `settle_steps` | 240 Hz, 15 fps, 120 settling steps. `warmup_renders` is 8 additional initial render calls. | 500 Hz, 20 fps, 300 settling steps. Physics frequency must be an integer multiple of render fps. |
| `closed_jaw_rad`, `phase_seconds` | 0 rad; [2,1.6,1.2,2] s for approach, descend, close, lift. | 0.04 rad; [1.5,1.2,0.7,1.5] s in the same order. |
| Placement | `target_xy_m` [0.257,0.013]. Add `approach_offset_xy_m` [−0.006,0] to the measured XY before inverse kinematics. | `model_target_xy_m` [0.257,0.013] in MJCF. At initialization, sample XY between `target_xy_min_m` [0.248,−0.028] and `target_xy_max_m` [0.27,0.028]. The execution seed comes from the simulation workbench or the explicit CLI argument. |
| `spawn_clearance_m`, initial contact | Cube bottom starts 0.0001 m above table. Settled centre Z must lie strictly inside `initial_cube_z_range_m` [0.008,0.012]. The contact force norm must exceed `contact_threshold_n` 0.001 N. | Initial bottom clearance is 0.001 m. A pad/table contact is an active native contact constraint. |
| Cameras | `overhead_focal_px` 580 px. `overview_position_m` [0.60,−0.53,0.35] looks towards `overview_look_at_m` [0.15,0,0.13]. | `overhead_fovy_deg` 38°, `overview_fovy_deg` 36°. `overview_position_m` [0.66,−0.65,0.52]; `overview_xyaxes` [0.82,0.57,0,−0.30,0.43,0.85] contains camera X then Y direction. |
| `yellow_mask` | Red must exceed `min_red` 90; green must exceed red × `min_green_red_ratio` 0.56; blue must be below green × `max_blue_green_ratio` 0.65. Accepted connected area is `area_px` [16,2000], inclusive. | Red >90, green >`min_green` 65, green/red >0.58, blue/green <0.60. Accepted area [16,2500] pixels. Both operate on 8-bit RGB. |
| `jpeg_quality`, `solver_iterations` | Quality 83. PhysX articulation iterations [32 position,8 velocity]. | Quality 80. MJCF solver iterations 80. |
| `friction`, contact | [1,1] for dynamic and static material friction. `contact_offset_m` 0.0005 m. | [1,0.005,0.0001] for sliding, torsional and rolling friction. |
| Drives | `arm_drive` [160,2,5] and `jaw_drive` [4,0.08,0.35] specify stiffness per radian, damping per radian/second and maximum torque in N·m. The USD builder converts angular gains to the engine's per-degree convention. | `position_gains` [85,110,90,45,22,3] in actuator order. `arm_max_force_nm` 5 and `jaw_max_force_nm` 0.5 limit torque symmetrically. Hinge `joint_damping` is 0.08 and `joint_armature` is 0.001. |

For a two-second hold study, set `motion.hold_seconds` to 2.0 and keep the evaluator fixed. At default frequencies this yields 480 Isaac hold measurements and 1,000 MuJoCo measurements. Use the new revision as the cohort label and compare against a matched run on that engine. Numerical durations are rounded to the nearest native physics step. These settings apply to simulated RoArm grasps.
