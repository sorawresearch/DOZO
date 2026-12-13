# 从工作台记录到仿真与真机验证

## 第一次运行仿真实验

在侧边栏打开 **Loops → World transfer**，或在 **Scene editor** 中点击 **World transfer**。使用工作区编辑者账号录示范、微调 OpenVLA，再检验它能否在新布局中抓起黄色积木并持稳。两台机械臂都可以保持断开。

1. 在空白 **Scene editor** 中点击 **World transfer → Load example layout**。编辑器会显示一台 RoArm-M3 和地面上的黄色积木。给场景命名，点击 **Save scene**。如需保留已有场景，先点 **New scene**。
2. 再次打开 **World transfer**。在 **New experiment** 下点击 **Use simulated capture**，保留默认变体数，再点 **Create transfer experiment**。示例加载的是该布局在 MuJoCo 中实际渲染的彩色图和对齐深度图，相机位姿和目标像素都来自仿真。[采集来源](/docs/examples/world-transfer/provenance.txt) · [原始彩色图](/docs/examples/world-transfer/rgb.png) · [完整采集文件](/docs/examples/world-transfer/capture.json)
3. 在 **Worlds** 选中 **reference** 卡片，点 **Open scene**。在 **Scene simulation** 选定物理引擎和 **Run → Demonstrations**，再点 **Run simulation**。运行中看实时画面，完成后看回放和持稳测量。回到 **World transfer → Worlds**，选择另一张标为 **Accepted** 的变体卡片，点 **Save as scene revision**，再用同样步骤录制示范。
4. 进入 **World transfer → Training**。把参考场景的录制加到 **Training**，把变体的录制加到 **Validation**。选训练方案、显卡和最长运行时间，点击 **Train OpenVLA on selected worlds**。关闭页面再打开，从 **Training runs for this experiment** 可找到训练记录、曲线和检查点。
5. 在 **Worlds** 选择未参与前两步录制的第三张通过检查的布局卡片，按需保存场景版本。点击 **Test a checkpoint**，选上一步产出的检查点，勾选 **Reserve one sealed trial for this checkpoint and world**，点击 **Run policy test**。在 **Evaluation & handover** 选择已结束的运行，点 **Record simulation evaluation** 登记结果，再点 **View run and replay** 查看回放。完成运行后可能显示 **Failed**，这项结果会保留，页面也会说明当前无法交接的原因。

World transfer 是位于当前场景草稿之上的独立页面，分四步：**Capture**、**Worlds**、**Training** 和 **Evaluation & handover**。步骤条上每一步都显示是否完成和一行状态，例如通过检查的布局数，或最新训练运行的分组。在 **Worlds** 中，每张卡片按参考场景画出示意俯视图：支撑面、其他固定物、机械臂底座、采集带有 `base_from_color` 时的相机位置，以及按偏移放置的积木。外形只按各物体的偏航角旋转。未通过检查的卡片变暗，并写出未通过的检查项。标签说明该布局的用途：**Train** 与 **Validation** 取自引用本实验的最新训练运行；**Held out · sealed** 表示该布局已登记封存评测；**Unassigned** 表示尚无训练运行或封存登记使用它。选中卡片后，侧栏列出种子、XY 偏移、物理引擎和每项检查，并提供 **Test a checkpoint** 与 **Open scene**。**Evaluation & handover** 将仿真评测与实机交接并排显示，下方的 **Evidence chain** 标出采集、布局、检查点、试验、评测、交接和实机评估中哪些环节已有记录。

示例中机械臂位于原点，积木 XYZ 为 [0.255, 0, 0.0001] 米，使用地面支撑，两者均无旋转、缩放为 1。换用自己的布局时请选 **Use my own capture**。走完仿真流程可得到带来源的观测、按布局分开的训练和验证数据、冻结检查点以及留出布局的原生回放。训练曲线衡量预测示范动作的表现，留出布局的测量用于判断抓取是否成功。

## 从一份观测建立参考场景

1. 将 RoArm-M3、黄色积木和支撑面放进场景，按实物尺寸和位置保存。长度单位是米。同型号设备也要选对具体实例。
2. 进入 **World transfer → New experiment**，选机械臂、积木和支撑面，上传采集元数据 JSON 及其对应的已校正 RGB PNG。下面是一个 640 × 480 的模拟相机示例。导入实拍时使用原记录里的时间、相机实例、内参和观测来源。建好实验后，可在 **Capture** 步骤查阅原始观测及其参数。
3. 要验证实测表面位置，还需要与彩色图对齐的 16 位深度 PNG、每个深度计数对应的米数、目标表面的像素坐标、机械臂实例 ID、标定 ID 和从彩色相机光学系到机械臂基座的刚体变换。平台反投影这个像素，计算它与场景中积木表面的距离。只有彩色图时，系统保留原图并标记为图像关联。
4. 打开 **Worlds** 查看参考场景和随机种子生成的 XY 布局。未通过检查的布局会保留原因。将通过检查的变体另存为可运行场景。能把相机定位到场景中时，两种引擎都使用其投影渲染。实测采集需要相机外参和下节说明的基座配准。缺少依据时使用场景的仿真相机。

```json
{
  "device_id": "camera-example",
  "captured_at": "2026-11-26T10:00:00Z",
  "origin": "simulated",
  "intrinsics": [[600, 0, 319.5], [0, 600, 239.5], [0, 0, 1]]
}
```

彩色图形状为 `[H,W,3]`、类型为 uint8，深度图形状为 `[H,W]`、类型为 uint16。像素写成从 0 开始的 `[column,row]`。4 × 4 的 `base_from_color` 使用米作为平移单位，光学系各轴指向右、下、前。平台保存原始 PNG 和 SHA-256。观测来源由导入者声明，模拟表面吻合与实测表面吻合分别记录。

如果 D455 实测采集包含与已验收标定一致的相机序列号 `camera_serial`，还可以从图像定位已知尺寸的积木。打开 **Capture**，检查叠加标记，确认该像素正好位于积木顶面中心，再点 **Create reference from measured position**。系统根据深度计算积木的 XY，用已知支撑高度和积木尺寸检查其顶面高度，另存场景和子家族。父场景保留原位置。侧面上的点不足以推定顶面中心。

## 登记真机基座坐标系

相机标定产生的是相机光学系到 RoArm 固件基座的变换。仿真模型有自己的资产原点。生成实测参考场景和执行物理动作时，在采集元数据中提供独立的 `base_registration`，并绑定实际的 `camera_serial` 和 `robot_device_id`。缺少这些证据的既有采集仍可查阅。

| 字段 | 填写方法 |
|---|---|
| `schema`、`asset_id`、`robot_device_id` | 分别填 `dozo.roarm.base_registration.v1`、`roarm-m3` 和已登记的具体设备实例。 |
| `from_frame`、`to_frame`、`root_from_firmware` | 从 `firmware_base` 到 `urdf_world` 的右手刚体 4 × 4 矩阵。用它左乘以米计的齐次坐标点，得到资产根系坐标。 |
| `fit`、`holdout` | 两个列表均由实测对应点组成。每条包含 `firmware_m` 和 `root_m` 两组三维坐标，单位均为米。至少用六组在空间中分散的点拟合，另留至少两组独立点验证。 |

用经测量的治具取得两个坐标系中的对应点。验证侧坐标须独立测量，用待检矩阵反推坐标再计算误差会使结果失去意义。世界配置中的 `min_fit_points` 和 `min_holdout_points` 默认为 6 和 2；每组最多 64 点（`max_points_per_group`）。默认要求测点彼此间隔至少 10 毫米（`min_separation_m`），拟合点跨度至少 80 毫米（`min_span_m`），离主轴和测量平面的纵深至少 15 毫米（`min_depth_m`）。拟合和留出点最大残差分别为 5 和 8 毫米（`max_fit_error_m`、`max_holdout_error_m`）。即便使用单位矩阵，也需要测量依据。单个姿态下观察到的高度偏差不足以确定这个变换。

## 录示范、训练和评测

1. 从世界家族打开一个场景，选择 **Run → Demonstrations**，在 Isaac Sim 或 MuJoCo 录制。检查回放、双侧接触和离台高度。在相同布局选 **Run → Open-jaw** 并点 **Run open-jaw control** 跑张爪对照，可以检查漏抓是否被正确判为失败。**Open-jaw control** 卡片会把对照与最新一次专家示范并排比较。
2. 进入 **World transfer → Training**，添加不同世界的录制，整组分配给训练集或验证集。相同布局换名字不能跨分组，重复片段也不能混入。清单保留原场景、执行、片段、摘要和分组。标为 `within_capture` 表示两个分组有同一份来源图像。标为 `disjoint_capture_images` 只说明原始图像摘要不同。
3. 选择 **OpenVLA 7B · World transfer LoRA**、GPU 和运行预算。在对应的训练运行中查看检查点。默认科研配置每个训练片段最多取 24 帧、每个验证片段最多取 12 帧，训练 100 个优化步，每步累积一次梯度。四步 Scene editor 配置用于快速验证链路。[训练配置](../configs/robot_learning/policies/vla/openvla/world-finetune.json)
4. 打开第三个布局，选择 **Run → Policy test** 和刚生成的检查点，在启动前勾选封存评测。系统核对训练和验证布局，登记场景、模型摘要、计划与运行 ID。失败或中断也占用此次名额。编辑者能查看布局，这种做法记录的是事前约定的评测。
5. 在 **Evaluation & handover** 登记结果。重新打开实验可找回回放、原生测量和检查点。通过条件是最后连续 1 秒内，每一物理步离台高度至少 50 毫米，至少 95% 的步同时接触两侧夹爪，且没有支撑面接触。窗口不完整不能判定通过。统计成功率时保留失败记录。

示范控制器可以读取仿真物体状态。OpenVLA 的输入是执行前的 RGB 和任务指令。每段数据的 RGB 为 `[T,H,W,3]`，对应动作是 `[T,7]`，前三维是世界系 TCP 位移（米），中间三维是旋转增量（弧度），末维是二值夹爪指令。真机回读的是六个关节实测值。[Scene editor 手册](scene-studio.zh-CN.md)

工作区编辑者可向 `/api/scenes/runs` 发送 POST 请求，指定 `mode` 为 `method`、`method` 为 `visual-target`，并提供引擎、场景 ID、家族 ID 和世界 ID，运行仅用于仿真的视觉目标选择试验。黄方块任务需要已标定的采集相机。配置的视觉模型接收仿真渲染的 RGB 图像并选出像素，仿真器将像素投影到方块顶面。首次运行前将 `sealed_evaluation` 设为 `true`，即可按世界与方法摘要预留封存试验。相同组合一旦用于开发试跑，便无法再封存。完成后通过 `/api/scenes/worlds/{family_id}/evaluation` 提交家族版本、世界 ID 和运行 ID 登记结果。此类试验不能交接到真机。

## 准备真机交接

工作站工作区编辑者或平台管理员可以为具体机械臂准备交接包。选中设备实例、仿真评测与已验收的标定，查看包内的阻塞原因。包记录相机、检查点、世界坐标变换、动作限制和各项证据摘要。实际执行要求对应模拟评测通过、实测深度表面吻合、标定与设备一致、设备已接入且现场控制站已完成配置。当前可对接的已验收标定是 Arm A 与 D455。仿真中移动过的积木适合检验鲁棒性。交给真机前，还须在与当前实物布局对应的实测参考场景中评测同一个冻结检查点。

网页负责准备交接，现场站持有控制器和实体保持运行开关。启用时逐项核对[现场调试与配置说明](physical-station.zh-CN.md)。

在 **Evaluation & handover → Physical trial register** 按批次登记试次、用途、预定判据、交接包和步数。下载计划，向既有工位命令传入 `--plan plan.json --output /path/to/station-outbox`。每个计划在此目录中占一个单独子目录，中断后保留原目录。无预登记的离线试次单独统计，不进入开发发布。

导入已结束试次的 `trial.json`，再在 **Station frames → Resume and confirm delivery** 选择原始 `rgb-*.png` 和 `terminal.png`。重新打开页面或重试上传时仅补传缺帧。登记表分别显示计划待回、已回报、中断、待确认帧和待审核数量。命令确认丢失保留为执行未知；终态图像缺失保留原因。旧版 v1 试次继续按历史轨迹读取。

操作员单独提交判定、独立证据 PNG 和说明。回传确认后，编辑者可以在 **Station frames → Release for development** 发布已复核的开发试次。**Datasets → Reviewed physical development episodes** 提供原计划、轨迹、判定、帧摘要和基于实测通道生成的数据视图。独立评测保留在试次登记表内。针对开发失败，可以重新实测同一设备和目标的位置，再点 **Link target remeasurement** 登记假设和新场景版本。

预登记时设置 **Recording source**。录制人工示范时，操作员在已调试的工位界面操作机械臂。向工位采集命令传入下载的计划、对应步数和 `--observe-only human_demonstration`。对外部操作员接管的片段使用 `--observe-only operator_takeover`。这两种模式按交接包的最短运动间隔采集带时间戳的 RGB、关节和 TCP 实测位姿，最后一帧用于计算最后一个动作。训练清单保留实际曝光间隔。现场推理服务仅用于自主策略试次。

在 **Datasets → Reviewed physical development episodes → Fine-tune on human demonstrations** 选择同一任务下两个审核成功的人工示范。按设备将同一批次、同一 UTC 采集日分别锁在同一个分组内。选择 GPU 启动训练后，Simulation Computer 将原始 RGB、世界系 TCP 实测增量和夹爪状态固化为既有 OpenVLA 配方的数据，并逐步检查时间对齐和终态帧。自主策略、人工接管的数据可用于分析。关节目标及状态转移视图要求有已确认的实际关节目标和执行后反馈。

## 配置与复现

| 参数 | 默认值 | 用途 |
|---|---|---|
| `count`、`seed`、`offset_xy_m` | 6、17、0.025 米 | 参考世界外再生成 6 个候选。每个横向分量在 ±25 毫米内采样，相同输入可复现布局。 |
| `max_worlds`、`max_offset_m` | 32、0.15 米 | 可请求的最大变体数及各方向偏移上限。 |
| `max_capture_bytes`、`max_image_pixels` | 4 MiB、4,194,304 | RGB 与深度原始文件的合计字节数，以及单张图像像素数上限。 |
| `support_tolerance_m`、`clearance_m` | 各 0.001 米 | 支撑高度允许误差，以及台边或障碍物的间隙。 |
| `surface_match_tolerance_m` | 0.008 米 | 目标表面测量点到积木朝向相机各面的最大允许距离。落在积木内部或背后的点同样按这些面计算。 |
| `reach_min_m`、`reach_max_m` | 0.075 至 0.45 米 | 基座到目标的粗略可达范围，具体动作和接触交给原生引擎验证。 |
| `max_steps`、`max_frame_bytes`、`max_observation_age_s` | 32、4 MiB、3 秒 | 真机步数、单帧字节数、发出动作时的最大图像年龄。单步试验将步数设为 1。 |
| `max_translation_m`、`max_rotation_rad`、`max_joint_step_rad` | 0.005 米、0.04 弧度、0.08 弧度 | 单步平移和旋转向量的模长上限，以及独立的关节变化上限。 |
| `min_motion_time_s`、`control_timeout_s`、`model_timeout_s` | 0.5 秒、6 秒、120 秒 | 最短运动时间、控制器超时、模型通讯超时。图像新鲜度独立检查。 |

[世界配置](../configs/simulation/worlds.json)、[抓取协议](../configs/simulation/grasp.json)和[真机限制](../configs/project/physical-transfer.json)分别管理场景、评分和现场执行。工作区按 `var/dozo/scenes/worlds/families.sqlite3` 持久化采集与追加式证据，场景录制、视频、数据和权重仍由各自原有的注册表管理。科研助手可以从已登记的开发集失败提出下一组候选，记录原始实验和修改假设。[科研助手手册](research-assistant.zh-CN.md)

World transfer 借鉴 Real2Worlds2Real 对观测、世界变体、冻结策略评测和真机交接的分工。当前工作台的几何体由操作者摆放并标注可见表面。任意物体的图像重建、接触材料的实测拟合，以及真机抓取效果，都需要另外的实现或实验依据。[借鉴的来源](https://github.com/real2worlds2real/real2worlds2real/tree/6c5ef5fc461a3a8830dff810231e2af0f89f1e6f)

## 校准并检查生成的场景

在 **World transfer → New experiment** 中将 **Variation profile** 设为 **Tabletop cousins**。固定种子后，可以复现目标放置位置、偏航角、长宽高、黄色外观、支撑面配色和照明。物化前会检查可达范围、障碍间隙、支撑和夹爪开口。参考场景保留采集时的外观，每个通过的变体可以另存为独立场景版本。

| 测量 | 如何准备数据 | 结果如何解读 |
| --- | --- | --- |
| 水平滑动 | 让物体在同一水平面上自由直线滑行。每条轨迹包含以秒为单位的时间和以米为单位的有符号位移。以整次释放为单位划分 `fit` 和 `holdout`。 | 用拟合集的完整轨迹估计动摩擦系数。拟合轨迹和留出轨迹都需要在释放后采到运动中的位置。如果第一次采样时物体已经停下，请提高采样频率。仅凭停止距离无法确定或验证减速度。固定该系数后，每条留出轨迹仅用前 `initialization_samples` 个位置（默认 3 个）估计起点和初速，其余位置用于计算预测误差，单位为米。 |
| 自由落体反弹 | 添加独立释放的 `bounce` 数据。从静止释放开始，记录物体底部距支撑面的高度，单位为米，直到观察到首次反弹的最高点。 | 系统估计有效法向恢复系数。MuJoCo 另用原生接触求解器在拟合释放上搜索阻尼，并报告留出反弹高度的误差及默认接触参数的对照结果。 |
| 单摆 | 独立记录自由摆动装置，每条含秒和角度弧度。每次释放至少记录四个完整周期，留出整次独立释放用于验证。 | 系统对摆幅修正后，以周期估计有效摆长，可用 `reference_length_m` 记录单独实测的几何长度并比较。此结果属于该单摆装置。 |

[模拟接触数据](/docs/examples/world-transfer/contact-tracks.json) 与[真实旋转传感器测量](/docs/examples/world-transfer/pendulum-tracks.json) 提供了完整的输入示例。导入时记录来源，并指明属于实测还是仿真。[数据出处](/docs/examples/world-transfer/provenance.txt) 包含引用和处理方式。原始轨迹和结果持久化在当前工作区。接触与单摆检查入口分别是 `POST /api/scenes/worlds/physics-fit` 和 `POST /api/scenes/worlds/pendulum-fit`。可通过 `GET /api/scenes/worlds/physics-fits` 查询列表，路径后加校准 ID 可取得原始数据和结果。

通过留出验证的接触参数可以应用在变体的目标和指定支撑面上。MuJoCo 使用接触对阻尼模拟反弹，Isaac 在目标和支撑碰撞体上应用法向恢复系数。用于真机迁移时，需要用同一真实观测分别验证各引擎的动力学。相机图像提供几何和外观信息，物体运动轨迹提供接触参数的依据。[公开实测单摆实验](https://github.com/EnzeXu/Damped_Pendulum_Dataset/tree/cbf82673641ecd65e902ad5c38a048387649a2a0)

## 从网页完成重建和策略实验

1. 打开 **World transfer → Reconstruct from camera observations**。点 **Reconstruct simulator example** 可以使用六个原生仿真机位重建抓取场景，保留已登记的机器人底座位姿。使用自己的照片或视频时，在上传区下载标定板和设置样例，打印后实测方格边长，让标定板、物体保持固定，从多个不同位置拍摄。一起上传设置和媒体，已有相机标定也可以直接导入观测包。结果记录哪些画面用于拟合、哪些用于独立验证，并给出轮廓重合度和可用时的深度误差。保存 OBJ 或 USD，打开编辑器检查场景。
2. 从参考场景新建实验，选择 **Tabletop cousins**。用分开的拟合与留出滑动、跌落轨迹估计接触参数。在 **Physics measurements** 中可以重新查看每次标定和原始输入。抓取研究允许选择通过独立检查的接触标定，来源保留实测或仿真标记。
3. 打开 **Policy improvement studies → Run a new policy study**，选一条已完成的 MuJoCo 黄色方块示范。选择一个有已登记 RoArm 和目标方块的重建场景及一条通过的接触标定，可额外测试重建场景的变体。想复用经验时，先选一项已验证技能的研究，再勾选复用。点 **Start policy study** 后，后台预留 GPU 0，运行代理和学习器，冻结三组权重，在相同的未见布局和重置上评测。可以关掉网页，稍后回来查看。
4. 查看各组的通过次数。在同一布局、同一次重置下，对比基线失败回放和改进策略回放，检查保持期间最低抬升、双指持续接触和桌面接触。可以下载逐步关节及接触轨迹、原生场景、模型、代理选样理由和图像。[学习流程、参数和技能复用](world-learning.zh-CN.md)

技能检索调用借鉴自 Real2Worlds2Real 的策略库。网页实验使用 DOZO 的 RoArm 后端和 RGB 学习策略。[借鉴版本的公开范围](https://github.com/real2worlds2real/real2worlds2real/blob/b329d852320776aadfd41ad806c0f7075c2d2f7f/README.md#scope-and-limits)

[拍摄方法和标定板使用说明](photo-reconstruction.zh-CN.md)

## 现场控制站命令

在已验收的现场控制站加载 ROS 2 环境后，可参考下列命令，替换为自己的文件、SSH 主机别名及解释器路径。每次使用新的输出目录。

```sh
cd /opt/dozo/current/workcell-policy
python3 -m dozo.hardware.deployment.physical_trial \
  --package /path/to/handover.json --commissioning /path/to/site.json \
  --output /path/to/new-trial-directory --steps 1 \
  --research-host research-host --research-root /opt/dozo/current \
  --research-python /opt/dozo/.openvla-venv/bin/python
```

## 检查研究主机上安装的工具

World transfer 工具固定于 `configs/simulation/world_transfer.json` 里的修订 `b329d852320776aadfd41ad806c0f7075c2d2f7f`，存放在与活动版本同级的 `tools/world_transfer/`。例如安装在 `/srv/research/current` 时，工具目录为 `/srv/research/tools/world_transfer/`。早期安装留在 `tools/real2worlds2real/` 的目录，会一直用到 `tools/world_transfer/` 出现为止。在源码目录运行时使用 `XDG_DATA_HOME` 下的 `dozo` 目录，默认为 `~/.local/share/dozo`。运行 `cd /opt/dozo/current/runtime`，使用 `.venv/bin/python -m dozo.scenes.astra install` 安装或检查，使用 `.venv/bin/python -m dozo.scenes.astra astra-e2e schemas` 检查接口。同一入口支持 `real2sim-harness`、`calibrated-scene-reconstruction`、`astra-station`。这些命令名来自借鉴的包。

## 验证工位交接资格

在固定参考家族内选择对同一个静止方块的第二次实测采集，核对目标实例、相机和标定，确认标注点是顶面中心。系统按已归档的场景容差计算平面误差与高度误差。独立检查不会重拟合位置，新的失败测量会阻止后续签发合格包。

对同一冻结权重，在实测参考布局使用 **Apply station action, timing and step limits** 运行并记录一次通过的评测，另在不同布局记录一次预先预约的通过结果。v2 交接包绑定独立测量、权重、评测回执及当前工位配置。草稿展示仍缺的条件。历史 v1 包和已有试次可以继续查阅导入，新物理试次需要 v2。仿真检查动作限幅、控制间隔、观测时效和步数；ROS/MoveIt 规划、帧时序与物理跟踪误差需要已调试的工位实测。

在已调试工位测链路时延时，保留模型连接参数，添加 `--latency-only`，指定新的输出目录和采样数，省去试次计划。该命令采集相机原图、请求真实模型并校验候选动作，全程不下发运动指令。在 `inference-timing.json` 可查每帧曝光、回包时间、候选动作就绪时的帧龄、中断原因和已返回候选中的过期比例。

## 配对评估与技能复用

在交接页的 **Paired native evaluations** 中预登记已物化的世界、检查点摘要、引擎和重置种子。选择尚未评测过的世界与权重组合。两种引擎使用同一种子的确定性初始关节偏移。逐格启动并记录原生判定，启动失败也保留预约。JSON 导出包含全部计划格、尝试、中断、可评分及成功数，无法评分的格子保留原状态。历史一次性预约沿用原协议。

在 **Policy improvement studies** 中打开使用了技能卡的研究，选择匹配的无卡研究。系统核对预登记协议、基础示范及实际示范数，逐布局展示有卡、无卡、随机纠正选样的留出成功率，并计算按布局平均的配对差异。开发集达标记录单独保存。Scene editor 展示检查点任务、观测、动作与控制时钟；轨迹策略使用专用 MuJoCo 研究执行器，预测模型要进入闭环还需要控制器。

工位交接采用家族内该权重最早登记的独立预约或矩阵。矩阵须在开跑前填写最低成功比例，该检查点在所有非参考布局的格子都须有评分。交接包保存计划 ID、分母、成功数及全部报告摘要，有中断或缺失时不能单选一个成功格来获得资格。

### 上报工位接收程序版本

在工位接收程序安装目录（默认 `/opt/dozo/current/workcell-policy`），使用现有 commissioning 配置运行 `python -m dozo.hardware.deployment.station_protocol --commissioning /path/to/station.local.json > station-capability.json`。命令可离线执行。在实测实验族的 **Evaluation & handover → Physical handover → Commissioning capability report** 导入 JSON。回执记录最高及支持的可执行版本、设备和标定标识、配置摘要，导入操作也会记录操作员。

从未上报的工位显示 **Unknown**。只支持 v1 的工位会显示需升级接收程序才能执行 v2。两种情况都能继续仿真并导出待核验交接包。v2 回执只核验协议兼容性。执行时工位再次核对当前接收程序和本地配置摘要。更新程序能力或 commissioning 配置后应重新出包，历史 v1 包仍可复核。
