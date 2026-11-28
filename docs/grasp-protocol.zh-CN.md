# 黄色积木抓取实验配置

[抓取配置文件](../configs/simulation/grasp.json) · [English guide](grasp-protocol.en.md)

两个引擎使用同一份带版本号的实验配置。网页在提交时将配置固定到启动计划。直接运行仿真脚本时，默认读取已部署的仿真配置目录；回放已有协议可以将 `DOZO_GRASP_CONFIG` 指向保存的启动计划或完整抓取 JSON。引擎在启动物理仿真前检查全部字段，并把实际配置写入本次实验的 `grasp-config.json`。原生结果用 `grasp_config_revision` 保存规范化 JSON 的 SHA-256。归档按照这个修订号分组比较，无协议记录的历史实验单独成组。

下表为原有抓取实验的数值。各坐标为世界坐标，未注明 mm 的长度均以米为单位，数组参数依次对应列出的顺序。

| 共享配置字段 | 默认值与含义 |
| --- | --- |
| `schema_version`、`localizer_timeout_s` | 格式版本 1。独立的单帧目标选择进程最多等待 180 秒实际时间。Agentic 策略的模型调用预算单独配置。 |
| `scene.image_size_px`、`scene.overhead_position_m` | 图像宽高为 [640,480] 像素。俯视相机位于 XYZ [0.21,0,0.62]，沿竖直方向向下看。渲染和像素投影共用此位置。H.264 要求宽高均为偶数。 |
| `scene.cube_edge_m`、`scene.cube_mass_kg`、`scene.blue_xy_m` | 两个积木边长 0.020 m、质量 0.009 kg。蓝色积木 XY 为 [0.29,−0.067]。像素投影中，黄色积木名义顶面高度等于边长。 |
| `scene.home_arm_rad`、`motion.open_jaw_rad` | 五轴初始角 [−0.72,0.30,1.45,1.25,−1.57] 加夹爪开启角 0.75 rad。张爪对照试验在各阶段都保持这个开启角度。 |
| `motion.approach_z_m`、`grasp_z_m`、`lift_z_m`、`hold_seconds` | 工具中心在接近、下降和抬起阶段分别到达 0.100、0.011 和 0.103 m。保持最终姿态 1.0 秒仿真时间，每个物理步采集证据。 |
| `motion.ik_axis_weights`、`ik_position_tolerance_m`、`ik_axis_tolerance` | 逆运动学中，工具 Z、X 轴姿态残差的权重分别为 [0.12,0.05]。位置残差范数最多 0.002 m，单个加权姿态残差的绝对值最多 0.003。 |
| `evaluation.min_lift_mm`、`min_bilateral_fraction`、`max_table_contact_steps` | 保持阶段最低抬升量至少 50 mm，双指接触的物理步比例至少 0.95，允许接触桌面的步数为 0。高度相对初始静置高度计算。原始测量随实验保存。 |

| 引擎配置字段 | Isaac Sim | MuJoCo |
| --- | --- | --- |
| `physics_hz`、`render_fps`、`settle_steps` | 物理 240 Hz，图像 15 fps，静置 120 步。`warmup_renders` 表示初始额外渲染 8 次。 | 500 Hz、20 fps、静置 300 步。物理步频需为渲染帧率的整数倍。 |
| `closed_jaw_rad`、`phase_seconds` | 闭爪角 0 rad。接近、下降、闭爪、抬起时长依次为 [2,1.6,1.2,2] 秒。 | 闭爪角 0.04 rad，四阶段时长 [1.5,1.2,0.7,1.5] 秒。 |
| 目标位置 | `target_xy_m` 为 [0.257,0.013]；逆运动学求解前，在实测 XY 上加 `approach_offset_xy_m` [−0.006,0]。 | MJCF 内静态 `model_target_xy_m` 为 [0.257,0.013]。初始化采样下界 `target_xy_min_m` [0.248,−0.028]、上界 `target_xy_max_m` [0.27,0.028]。种子来自仿真工作台执行配置或 CLI 显式参数。 |
| `spawn_clearance_m` 和初始接触 | 生成时积木底面距桌面 0.0001 m。静置后的中心高度需严格位于 `initial_cube_z_range_m` [0.008,0.012] 之间，接触力模长超过 `contact_threshold_n` 0.001 N 才计为接触。 | 初始底面距桌面 0.001 m，依据引擎激活的接触约束判断夹指和桌面接触。 |
| 相机 | 俯视焦距 `overhead_focal_px` 580 px。第三视角相机位置 `overview_position_m` [0.60,−0.53,0.35]，看向 `overview_look_at_m` [0.15,0,0.13]。 | 垂直视场角 `overhead_fovy_deg`、`overview_fovy_deg` 分别 38°、36°。第三视角 `overview_position_m` [0.66,−0.65,0.52]，`overview_xyaxes` [0.82,0.57,0,−0.30,0.43,0.85] 依次为相机 X/Y 方向。 |
| `yellow_mask` | 8 位 RGB。红色分量超过 `min_red` 90，绿色超过红色乘 `min_green_red_ratio` 0.56，蓝色低于绿色乘 `max_blue_green_ratio` 0.65。连通区域面积 `area_px` 取 [16,2000]，包含两端。 | 红色 >90，绿色 >`min_green` 65，绿/红 >0.58，蓝/绿 <0.60。面积取 [16,2500] 像素。 |
| `jpeg_quality`、`solver_iterations` | JPEG 质量 83。PhysX 关节求解器位置、速度迭代分别 [32,8]。 | JPEG 质量 80。MJCF 求解迭代次数 80。 |
| `friction` 和碰撞 | 动、静摩擦系数 [1,1]。`contact_offset_m` 碰撞接触偏移 0.0005 m。 | 滑动、扭转、滚动摩擦系数 [1,0.005,0.0001]。 |
| 驱动参数 | `arm_drive` [160,2,5]、`jaw_drive` [4,0.08,0.35] 依次为每弧度刚度、每弧度/秒阻尼与最大力矩 N·m。生成 USD 时把角度增益换算到引擎的每度约定。 | `position_gains` [85,110,90,45,22,3] 对应六个执行器。`arm_max_force_nm` 5、`jaw_max_force_nm` 0.5 对称限制力矩。`joint_damping` 0.08 是关节阻尼，`joint_armature` 0.001 是附加关节惯量。 |

例如，只把 `motion.hold_seconds` 改为 2.0，保持评分条件相同。使用默认步频时，Isaac 将记录 480 个保持步，MuJoCo 记录 1,000 个。依据新修订号选择实验组，并在同一引擎内对照基线。各阶段持续时间按最近的物理步数取整。这些配置只用于仿真 RoArm 抓取任务。
