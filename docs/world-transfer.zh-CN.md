# 从工作台记录到仿真与真机验证

## 第一次运行仿真实验

打开 **Simulation → Scene editor → World transfer**。使用工作区编辑者账号录示范、微调 OpenVLA，再检验它能否在新布局中抓起黄色积木并持稳。两台机械臂都可以保持断开。

1. 在空白 **Scene editor** 中点击 **World transfer → Load example layout**。编辑器会显示一台 RoArm-M3 和地面上的黄色积木。给场景命名，点击 **Save scene**。如需保留已有场景，先点 **New scene**。
2. 再次打开 **World transfer**。在 **New experiment** 下点击 **Use simulated capture**，保留默认变体数，再点 **Create transfer experiment**。示例加载的是该布局在 MuJoCo 中实际渲染的彩色图和对齐深度图，相机位姿和目标像素都来自仿真。[采集来源](/docs/examples/world-transfer/provenance.txt) · [原始彩色图](/docs/examples/world-transfer/rgb.png) · [完整采集文件](/docs/examples/world-transfer/capture.json)
3. 在 **Worlds** 选中 **reference** 卡片，点 **Open scene**。在 **Scene simulation** 选定物理引擎和 **Run → Demonstrations**，再点 **Run simulation**。运行中看实时画面，完成后看回放和持稳测量。回到 **World transfer → Worlds**，选择另一张标为 **Accepted** 的变体卡片，点 **Save as scene revision**，再用同样步骤录制示范。
4. 进入 **World transfer → Training**。把参考场景的录制加到 **Training**，把变体的录制加到 **Validation**。选训练方案、显卡和最长运行时间，点击 **Train OpenVLA on selected worlds**。关闭页面再打开，从 **Training runs for this experiment** 可找到训练记录、曲线和检查点。
5. 在 **Worlds** 选择未参与前两步录制的第三张通过检查的布局卡片，按需保存场景版本。点击 **Test a checkpoint**，选上一步产出的检查点，勾选 **Reserve one sealed trial for this checkpoint and world**，点击 **Run policy test**。在 **Evaluation & handover** 选择已结束的运行，点 **Record simulation evaluation** 登记结果，再点 **View run and replay** 查看回放。完成运行后可能显示 **Failed**，这项结果会保留，页面也会说明当前无法交接的原因。

World transfer 是一个分四步的对话框：**Capture**、**Worlds**、**Training** 和 **Evaluation & handover**。步骤条上每一步都显示是否完成和一行状态，例如通过检查的布局数，或最新训练任务的分组。在 **Worlds** 中，每张卡片按参考场景画出示意俯视图：支撑面、其他固定物、机械臂底座、采集带有 `base_from_color` 时的相机位置，以及按偏移放置的积木。外形只按各物体的偏航角旋转。未通过检查的卡片变暗，并写出未通过的检查项。标签说明该布局的用途：**Train** 与 **Validation** 取自引用本实验的最新训练任务；**Held out · sealed** 表示该布局已登记封存评测；**Unassigned** 表示尚无训练任务或封存登记使用它。选中卡片后，侧栏列出种子、XY 偏移、物理引擎和每项检查，并提供 **Test a checkpoint** 与 **Open scene**。**Evaluation & handover** 将仿真评测与实机交接并排显示，下方的 **Evidence chain** 标出采集、布局、检查点、试验、评测、交接和实机评估中哪些环节已有记录。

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
3. 选择 **OpenVLA 7B · World transfer LoRA**、GPU 和运行预算。在对应的训练任务查看检查点。默认科研配置每个训练片段最多取 24 帧、每个验证片段最多取 12 帧，训练 100 个优化步，每步累积一次梯度。四步 Scene Studio 配置用于快速验证链路。[训练配置](../configs/robot_learning/policies/vla/openvla/world-finetune.json)
4. 打开第三个布局，选择 **Run → Policy test** 和刚生成的检查点，在启动前勾选封存评测。系统核对训练和验证布局，登记场景、模型摘要、计划与运行 ID。失败或中断也占用此次名额。编辑者能查看布局，这种做法记录的是事前约定的评测。
5. 在 **Evaluation & handover** 登记结果。重新打开实验可找回回放、原生测量和检查点。通过条件是最后连续 1 秒内，每一物理步离台高度至少 50 毫米，至少 95% 的步同时接触两侧夹爪，且没有支撑面接触。窗口不完整不能判定通过。统计成功率时保留失败记录。

示范控制器可以读取仿真物体状态。OpenVLA 的输入是执行前的 RGB 和任务指令。每段数据的 RGB 为 `[T,H,W,3]`，对应动作是 `[T,7]`，前三维是世界系 TCP 位移（米），中间三维是旋转增量（弧度），末维是二值夹爪指令。真机回读的是六个关节实测值。[Scene Studio 手册](scene-studio.zh-CN.md)

## 准备真机交接

工作站工作区编辑者或平台管理员可以为具体机械臂准备交接包。选中设备实例、仿真评测与已验收的标定，查看包内的阻塞原因。包记录相机、检查点、世界坐标变换、动作限制和各项证据摘要。实际执行要求对应模拟评测通过、实测深度表面吻合、标定与设备一致、设备已接入且现场控制站已完成配置。当前可对接的已验收标定是 Arm A 与 D455。仿真中移动过的积木适合检验鲁棒性。交给真机前，还须在与当前实物布局对应的实测参考场景中评测同一个冻结检查点。

网页负责准备交接，现场站持有控制器和实体保持运行开关。启用时逐项核对[现场调试与配置说明](physical-station.zh-CN.md)。

在 **Evaluation & handover** 导入 `trial.json`，可保存每步输入图像摘要、模型建议、限幅动作以及执行前后的关节回读。各步原图保留在现场输出目录。中断时如未收到反馈，会保留“已请求、结果未知”的状态。另行提交抓取结论、证据 PNG、说明和审核身份。完成指定步数后，任务成功状态仍需依据现场证据判定。

## 配置与复现

| 参数 | 默认值 | 用途 |
|---|---|---|
| `count`、`seed`、`offset_xy_m` | 6、17、0.025 米 | 参考世界外再生成 6 个候选。每个横向分量在 ±25 毫米内采样，相同输入可复现布局。 |
| `max_worlds`、`max_offset_m` | 32、0.15 米 | 可请求的最大变体数及各方向偏移上限。 |
| `max_capture_bytes`、`max_image_pixels` | 4 MiB、4,194,304 | RGB 与深度原始文件的合计字节数，以及单张图像像素数上限。 |
| `support_tolerance_m`、`clearance_m` | 各 0.001 米 | 支撑高度允许误差，以及台边或障碍物的间隙。 |
| `surface_match_tolerance_m` | 0.008 米 | 目标表面测量点允许偏离积木表面的最大距离。 |
| `reach_min_m`、`reach_max_m` | 0.075 至 0.45 米 | 基座到目标的粗略可达范围，具体动作和接触交给原生引擎验证。 |
| `max_steps`、`max_frame_bytes`、`max_observation_age_s` | 32、4 MiB、3 秒 | 真机步数、单帧字节数、发出动作时的最大图像年龄。单步试验将步数设为 1。 |
| `max_translation_m`、`max_rotation_rad`、`max_joint_step_rad` | 0.005 米、0.04 弧度、0.08 弧度 | 单步平移和旋转向量的模长上限，以及独立的关节变化上限。 |
| `min_motion_time_s`、`control_timeout_s`、`model_timeout_s` | 0.5 秒、6 秒、120 秒 | 最短运动时间、控制器超时、模型通讯超时。图像新鲜度独立检查。 |

[世界配置](../configs/simulation/worlds.json)、[抓取协议](../configs/simulation/grasp.json)和[真机限制](../configs/project/physical-transfer.json)分别管理场景、评分和现场执行。工作区按 `var/dozo/scenes/worlds/families.sqlite3` 持久化采集与追加式证据，场景运行、视频、数据和权重仍由各自原有的注册表管理。科研助手可以从已登记的开发集失败提出下一组候选，记录原始实验和修改假设。[科研助手手册](research-assistant.zh-CN.md)

World transfer 借鉴 Real2Worlds2Real 对观测、世界变体、冻结策略评测和真机交接的分工。当前工作台的几何体由操作者摆放并标注可见表面。任意物体的图像重建、接触材料的实测拟合，以及真机抓取效果，都需要另外的实现或实验依据。[借鉴的来源](https://github.com/real2worlds2real/real2worlds2real/tree/6c5ef5fc461a3a8830dff810231e2af0f89f1e6f)

## 校准并检查生成的场景

在 **Scene editor → Real-to-World → Capture** 中选择桌面变体。固定种子后，可以复现目标放置位置、偏航角、长宽高、黄色外观、支撑面配色和照明。物化前会检查可达范围、障碍间隙、支撑和夹爪开口。参考场景保留采集时的外观，每个通过的变体可以另存为独立场景版本。

| 测量 | 如何准备数据 | 结果如何解读 |
| --- | --- | --- |
| 水平滑动 | 让物体在同一水平面上自由直线滑行。每条轨迹包含以秒为单位的时间和以米为单位的有符号位移。以整次释放为单位划分 `fit` 和 `holdout`。 | 每次释放的前三个位置用于估计初速。系统在拟合集上估计动摩擦系数，并报告独立留出轨迹的位置误差，单位为米。 |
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

## 检查科研主机上安装的工具

World transfer 工具固定于 `configs/simulation/world_transfer.json` 里的修订 `b329d852320776aadfd41ad806c0f7075c2d2f7f`，存放在与活动版本同级的 `tools/world_transfer/`。例如安装在 `/srv/research/current` 时，工具目录为 `/srv/research/tools/world_transfer/`。早期安装留在 `tools/real2worlds2real/` 的目录，会一直用到 `tools/world_transfer/` 出现为止。在源码目录运行时使用 `XDG_DATA_HOME` 下的 `dozo` 目录，默认为 `~/.local/share/dozo`。运行 `cd /opt/dozo/current/runtime`，使用 `.venv/bin/python -m dozo.scenes.astra install` 安装或检查，使用 `.venv/bin/python -m dozo.scenes.astra astra-e2e schemas` 检查接口。同一入口支持 `real2sim-harness`、`calibrated-scene-reconstruction`、`astra-station`。这些命令名来自借鉴的包。
