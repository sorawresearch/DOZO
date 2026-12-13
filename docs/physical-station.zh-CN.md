# 配置现场监督下的 RoArm 真机工作站

工作台导出绑定模型和仿真证据的交接包。现场工作站读取交接包，通过研究主机获取模型动作，在设备端完成规划、执行和实测反馈。默认模板关闭真机执行。现场控制器的标定和实物任务成绩需要操作员验证。[配置模板](../configs/project/physical-station.example.json) · [真机动作约束](../configs/project/physical-transfer.json)

## 绑定实验设备

1. 将配置模板复制到发布目录之外。填写机械臂实例、相机实例、D455 序列号、已验收的标定 ID，四项须与交接包一致。为每台机械臂指定独立的绝对 ROS 命名空间。规划服务、动作、实际关节与现场按钮都使用该命名空间下的相对名称。坐标系名称通过 TF 解析。相机话题与设备查询服务使用完整绝对名称。
2. 在现场载入 ROS 2 发行版和站点工作区。解释器需要 ROS 的 `rclpy`、`tf2_ros`、`geometry_msgs`、`sensor_msgs`、`std_msgs`、`control_msgs`、`moveit_msgs`、`realsense2_camera_msgs`，以及 NumPy、SciPy 和 Pillow。厂商 SRDF 定义了从 `base_link` 到 `hand_tcp` 的 `hand` 规划组，包含五个定位关节，另有夹爪关节。配置实际关节、坐标系前缀和两个控制器。[厂商 MoveIt 配置](../third_party/roarm_ws/src/roarm_main/roarm_moveit/config/roarm_m3)
3. 现场需要经过调试的真实 ROS 2 控制驱动、关节方向、限位、夹爪速度、最大作用力与独立停机装置。MoveIt 的执行动作需确实路由到物理 `FollowJointTrajectory` 控制器。夹爪 `GripperCommand.position` 按现场单关节的弧度解释，作用力上限按该控制器的实际单位设置，两者都需在现场驱动上核实。厂商示例中的 `roarm_driver` **订阅 joint_states 用于发送运动命令**。需要另行设置由实际六关节编码器产生、带同步时间戳的独立观测话题。DOZO 检查其发布者名称和命名空间。启用厂商示例或发布目标关节角都不能提供这一观测。与已有串口监控服务协调设备所有权。[厂商串口桥](../third_party/roarm_ws/src/roarm_main/roarm_driver/roarm_driver/roarm_driver.py)
4. 提供校正后的 `rgb8` 或 `bgr8` 彩色视频、配对 `CameraInfo` 以及 live DeviceInfo 服务。光学坐标系、序列号、分辨率和投影矩阵需匹配归档。校正图像使用同一 RGB 光学系，CameraInfo 的旋转为单位矩阵。发布基座到相机的标定 TF，以及基座到 TCP 的实测动态 TF。工作站需要同步系统时钟，过期、未来时间、相机或关节错配均会中止执行。
5. 在物理 MoveIt 规划场景里使用交接包的完整 `scene_id` 作为场景名，按实测位置配置桌面、障碍、机器人和合法的接触对。模板的 `collision_objects` 列出必须存在的障碍 ID。DOZO 检查对象存在，实际姿态和允许夹指接触的配置由操作员核实。每步使用有碰撞检查的笛卡尔规划，并检查完整关节路径。夹爪动作另用完整机器人的状态有效性服务逐段检查。
6. 配置独立的现场保持式按钮，由指定的本地发布者持续发出 `std_msgs/Bool` 心跳，初始为 false。启动后先释放，再按住。松开或心跳中断会取消进行中的动作；网络中断时，站点需要能独立停机。只有现场测完上述链路，才在本地副本中设置 `commissioned` 为 true。

## 时间与运动配置

| 字段 | 模板示例 | 用途 |
|---|---|---|
| `startup_timeout_s`、`deadman_timeout_s` | 30 s、0.35 s | 启动等待设备与按钮的时间、按住按钮后的最大心跳间隔。现场按钮与实测关节话题各限一个已绑定的发布者。 |
| `feedback_max_age_s`、`sync_tolerance_s` | 0.4 s、0.15 s | 传感器最大样本年龄，以及图像与内参或关节之间的最大采样时间差。 |
| `joint_limits_rad`、`joint_tolerance_rad` | 六对上下限、0.01 rad | 实测关节限位及起点、终点反馈容差。 |
| `camera_tf_tolerance_m`、`camera_tf_tolerance_rad`、`intrinsic_tolerance_px` | 0.002 m、0.015 rad、0.05 px | 实时相机外参及投影内参与标定的允许偏差。 |
| `planning_step_m`、`jaw_validation_step_rad` | 0.001 m、0.01 rad | 笛卡尔插值间隔和夹爪碰撞检查的最大采样间隔。 |
| `max_joint_velocity_rad_s` | 0.12 rad/s | 给机械臂轨迹各段重新分配执行时间使用的速度。夹爪动作的速度和力需由现场控制器另外限制。 |
| `gripper_open_rad`、`gripper_closed_rad`、`gripper_max_effort` | 0.75 rad、0 rad、0.3 | 夹爪两端的标定位置和现场控制器作用力上限。每次命令仍受交接包单步关节角度约束。 |

模型输出的世界坐标位移与转动增量会转换到实际基座，再做规划和运动。每一步都需读取新的编码器反馈。推理超过采集后有效期会让命令过期，执行后收不到确认会保留最后已确认的步骤并中止。[现场运行器](../dozo/hardware/deployment/physical_trial.py)

运行 `python3 -m dozo.hardware.deployment.physical_trial --help` 可查看现场命令行参数。自动化测试覆盖模拟 ROS 消息和替身服务。实物上的控制延迟、网络故障下的急停效果、运动学标定和任务成功率，需另行调试并做实物试验验证。

SSH 模型请求从开始写入到完整读回结果默认限时 120 秒，涵盖部分写入与读取。服务端等待下一次输入也限时 120 秒。独立的 126 秒进程定时器（模型与控制时限之和）负责终止卡住的权重加载或原生推理，并释放 GPU 锁。每次 ROS 派发有 6 秒用于规划、命令受理、完成和实测反馈，开始派发时图像年龄须在 3 秒内。退出时最多等 6 秒接收未确认的命令受理结果，再最多等 6 秒接收取消结果。控制器断连时仍需现场独立急停。

原生策略的抓取点在 link5 的 Z 轴 0.113 米处，姿态与 link5 一致。MoveIt 规划的是控制器工具点。Waveshare 原版 hand_tcp 位于 link5 的 Z 轴 0.115428 米处，XYZ 欧拉角为 [1.5708, −1.5708, 0] 弧度。现场应按机器人描述核对 policy_parent_frame、driver_tcp_xyz_m、driver_tcp_rpy_rad。运行器会校验这个固定 TF，在策略抓取点施加旋转，再将目标姿态换算到驱动工具点。[厂商固定关节](../third_party/roarm_ws/src/roarm_main/roarm_description/urdf/roarm_m3/roarm_m3.xacro)

D455 已验收的外参将光学坐标映射至控制器固件坐标。需实测固件基座与机器人模型根的多组对应点，按采集格式保存刚体配准和独立留出点。固定版 URDF 中 base_link 比模型根高 0.0701 米。交接包会连乘这些坐标变换，得到物理驱动基座下的相机位姿，以及执行动作所需的基座方向。缺少基座实测配准的历史图像仍可归档查看；执行真机交接需要补齐配准。

### 对齐仿真评测的起始姿态

打开交接 JSON，查看 `policy_initial_state.joint_names` 和 `joints_rad`。其中记录的是所选仿真评测开始时实际读出的关节角。前五项是按官方 URDF 顺序排列的定位关节，单位为弧度。对于第六项，工作站先计算夹爪在仿真开闭端点之间的开合比例，再换算到本站夹爪的实测编码器范围。调试时应核实物理编码器的正方向与零位符合 URDF 约定。

请在现场监督下用手动控制准备机械臂姿态。获取首帧时，工作站会逐个检查六个编码器读数与预期值的偏差，并使用 `joint_tolerance_rad` 作为容差。只要有一项超差，试验就会在模型发出运动前停止。例如，容差为 0.01 弧度而某个定位关节相差 0.05 弧度时，需要先手动调到位再开始。缺少起始编码器记录的历史评测仍可离线查看。
