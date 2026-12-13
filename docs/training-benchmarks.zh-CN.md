# 在 DOZO 训练和评测机器人策略

打开 **Training → Foundation models** 可选择官方模型并查看可用的预训练、微调配方。[基础模型训练手册](foundation-training.zh-CN.md)

在 Simulation Computer 的工作台打开 **Training → Overview**，页面标题为 **Training**。模型、训练数据、作业、检查点和评测均保存在 Simulation Computer。纯软件训练和评测在 Onboard Computer 离线时也可运行。

## 在网页选择训练设备和时限

提交前可在 **Training → Manage runs → Recipes** 查看 Simulation Computer 的检查结果。训练需要空闲的 CUDA GPU，还要备齐所选配方的文件。如果所有显卡正在使用或已被预留，请等待空闲卡。如果主机未检测到 CUDA GPU，请其管理员使用服务账户运行 `nvidia-smi`，确认能否看到显卡。

若缺少运行时文件，请把配方 ID 和卡片上的提示交给 Simulation Computer 的管理员。管理员可以按照 [OpenVLA 环境准备说明](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.zh-CN.md)，检查 `vla-monitor.json` 指定的 Python 解释器是否可执行，恢复缺失的内置训练模块，并使用对应的 `finetune.json` 运行 `openvla_prepare`，准备基础权重和清单。只有 LIBERO 配方还会检查配置中指定的示范文件。Scene editor 和 World transfer 配方使用各自的示范。配方目录检查文件是否存在，训练进程在加载时核验固定版本的文件。满足条件后，工作区编辑者即可提交。

1. 使用对目标工作区有编辑权限的账户登录研究工作台。进入 **Training → Manage runs → New training run**，在 **Recipe** 中选择 GPU 配方。表单可能已预选兼容的数值模型配方，切换到 GPU 配方后会显示相应的训练数据和计算资源选项。使用 Scene editor 配方时，选择该场景下已完成的一次示范录制。
2. 在 **Training parameters → Compute allocation** 设置 **Execution mode**、**GPU device** 或多张参与训练的卡，以及 **Wall time limit (seconds)**。卡号和名称来自 Simulation Computer。Scene editor 和评测弹窗也会按作业类型显示适用的选卡控件。
3. 点击 **Start fine-tuning**。服务器受理后会打开这次训练运行，记下地址或运行 ID。在 **Run details** 核对 **Requested GPUs** 和 **Wall time limit**。运行记录保存物理 GPU 的 UUID、配置版本，以及工作进程启动后确定的 UTC 截止时间。
4. 在 **Training curves** 查看逐步写入的优化指标。关闭网页后，可在 **Manage runs** 重新打开同一训练运行，查看曲线和结果。训练成功后，**Checkpoints** 里可以找到对应权重。需要主动停止时，点击 **Cancel run → Confirm cancellation**，等待作业进入终止状态。

| 工作负载 | 可选执行方式 |
| --- | --- |
| OpenVLA LoRA 微调（LIBERO 或场景示范） | 可选一张空闲 CUDA 卡。单机有至少两张空闲卡且运行环境支持 NCCL 时，可选择分布式数据并行（DDP），并逐一勾选参与的卡。每张卡均需容纳完整的 bfloat16 模型副本。 |
| OpenVLA 基准评测 | 每次评测选择一张 GPU。 |
| 数值动力学模型 | 初始拟合使用 CPU。从已有检查点微调时选择一张 CUDA 卡。 |

单卡主机选择 **Single GPU → GPU 0**。多卡主机可选择物理编号 1 和 3 训练 LoRA，每张卡运行一个进程。后台按照所选顺序记录 GPU 的 UUID 并限制进程可见的设备。当前训练器每卡每个微步读入一个样本，因此每次更新使用的总样本数等于「参与卡数 × 每卡梯度累积步数」。例如两张卡各累积两次梯度，每次更新就使用四个样本。编号为 0 的进程写入检查点和汇总指标。按相同有效批大小对比单卡与多卡时，请相应调整配方里的 `accumulation_steps`。使用不同 GPU UUID 的作业可并行。旧版 worker 和需要整台主机的渲染后端使用主机独占锁。

场景、跨世界和物理示范在分配 GPU 前准备到运行目录所在的文件系统。提交时检查可用字节和文件条目，复制归档文件前核对所需容量，准备完成后再次检查写入启动配置所需的空间。若准备期间卷已满或触发文件系统配额，临时输入会被清理。

部署配置文件为 [vla-monitor.json](../configs/research/vla-monitor.json)。已接纳的 OpenVLA 作业保留提交时的时限。

| 配置参数 | 默认值与约束 | 示例 |
| --- | --- | --- |
| `execution.default_wall_time_s` | 初始时限为 3,600 秒，适用于新的 OpenVLA 训练或基准评测。网页可填写不超过配置上限的正整数。 | 填 900 表示作业最长运行 15 分钟。 |
| `execution.max_wall_time_s` | 默认 86,400 秒，必须大于或等于默认时限。 | 配置 7,200 将所有新提交作业限制在两小时内。 |
| `execution.inventory_cache_s` | 默认缓存硬件列表 4 秒，可设 1–60 秒。提交时再次检查设备是否可用。 | 配置 2 可更频繁刷新。 |

超时后，监督进程先请求退出，等候 `training.shutdown_grace_seconds` 指定的宽限期（默认 4 秒），再终止属于该作业进程组的剩余进程。作业保留已经完整写入的优化步指标，记录 `wall_time_exceeded` 并释放资源。主动取消记录 `operator_cancelled`。数值训练队列原地升级，为选卡记录增加可空字段，历史实验保留原来的设备信息。


## 查看训练面板

打开 **Training → Overview** 默认查看最近一次 OpenVLA 训练。**Notices** 按 Settings 中的时区列出最近更新，点一行或 **Run details** 可打开原始记录。主实验为蓝色，对照实验为橙色，**Compare checkpoints** 和 Model arena 使用同样的颜色。名称末尾六位是运行 ID，同一配方的两次微调也能区分。选 **No comparison** 只看一次训练。两张运行卡片按同一顺序显示同样的指标。两次运行都没有记录的指标不显示，只有一次运行记录的指标在另一张卡片上显示 **Not recorded** 或 **Not run**。两次运行都保存了策略权重时，页头的 **Compare checkpoints** 会在 Compare 中打开二者。

在 **Robot benchmarks** 选评测套件，可看到整体与逐任务成绩。对每个检查点和套件，概览读取最近一次评测的记录。点相应的 **Report** 可以核对评分回合。原生仿真评测展示任务成功率，保留集评测展示模型预测与示范动作的一致程度。每条结果单独显示样本数或回合数。

**Compare** 可并排查看最多三个检查点。悬停在任务分组柱状图上可读数。成功率使用 0–100% 刻度，平移误差使用控制器原生单位。柱形下方的标签会区分部分结果、未计分和未运行。保留集指标仅在数据集和归一化参数的摘要一致时显示差值。归一化动作误差与夹爪准确率还要求每一帧都有有效预测。仿真成功率需要相同的评测协议和完整的轨迹覆盖。**Benchmarks** 保留各检查点的原始任务矩阵，并单独显示最近一份完整报告中适配器与其基础模型的配对结果。

在 **Training curves** 悬停可读数，点击图例可隐藏和恢复该条曲线。同一区域支持分组、搜索和展开单图，可查看指标定义和每次训练的统计量。指向原 Metrics 视图的旧链接会打开这一区域。OpenVLA 的 **Step** 表示优化步，CPU 模型用 **Epoch** 表示训练轮次。记录了训练耗时的作业还能按 **Time** 查看。**Log** 只绘制正值。平滑值控制每次实验曲线各自的指数移动平均，调到零可读原始曲线。用 **Copy chart link** 可以把同一指标和所选检查点分享给可访问实验室网络的同事。[打开训练概览](/workbench/#training)

最新读数旁的箭头显示相对首个绘制值的变化。每次训练使用各自的采样时间。缺测处断开曲线，下一次测量重新开始平滑。孤立的测量用点表示。同一时刻有多条记录时，悬停可按记录顺序查看。展开图表后点击 **SVG**，可保存当前可见的曲线、刻度和图例。研究分析图表按需加载 Apache ECharts，设备实时监控使用 uPlot。

**Manage runs** 集中管理启动、取消、完整运行库、检查点下载和评测回放。以前只包含作业 ID 的链接仍打开该作业详情。[打开 Manage runs](/workbench/?view=runs#training)


## 快速跑通

1. 打开 **Manage runs → New training run**，选择 **OpenVLA 7B · LoRA**（`openvla-lora`）并点击 **Start fine-tuning**。本示例从公开的 OpenVLA 7B 权重训练 LoRA 适配器。输入为逐步对齐的 LIBERO 彩色图像、语言指令和七维末端动作。四段训练示范提供 24 帧，两段独立的保留示范提供 6 帧。
2. 在运行列表选中这次训练运行，查看每次优化器更新。训练结束后，在同一组保留帧上比较基础和微调后的策略。检查点包括适配器权重、适配器配置和动作归一化参数，复用时需要对应的基础模型。
3. 点击 **Run benchmark**，选已完成的检查点和 **two-task smoke** 套件。仿真器在每一步把相机画面交给模型，执行预测动作，再判断 LIBERO 定义的任务目标是否达成。点开任务查看终止原因、动作数、回放和记录。
4. 单独运行 **held-out action** 套件，可在相同的保留帧上重做动作评测。**LIBERO Spatial · ten tasks** 套件会为每条空间指令运行一个初始状态。第一次安装建议先跑双任务套件，便于快速核对链路。
5. 在 **Manage runs** 通过 **Panels** 重新打开已关闭的面板。可以按指标组筛选、放大曲线或点开单项任务。打开运行链接或刷新页面后会返回相应作业。评测记录能追溯到所用的训练检查点。

## 如何解读指标

| 面板 | 回答的问题 | 判读时一起看什么 |
| --- | --- | --- |
| 优化过程 | 适配器是否在更新？ | 对照训练损失、梯度范数和学习率，可按更新步或时间查看。一个小批次的损失也受该批样本难度影响。 |
| 动作预测 | 模型输出与示范有多接近？ | 训练阶段使用教师强制。保留帧评测用图像与指令生成动作，同时看归一化误差、分轴误差、夹爪开合、有效预测数和总帧数。 |
| 资源与速度 | 机器能否持续支撑运行？ | 看样本吞吐、耗时、训练进程峰值显存和逐动作推理延迟。比较速度时需要相同的硬件和预热条件。 |
| 任务表现 | 机器人是否完成指令？ | 看原生成功数、已评分与计划回合数、执行错误、动作步数和回放。快速测试每个任务只有一个初始状态，泛化能力需要多起点、多种子和更多独立示范。 |

## 配置与归档

[训练工作区配置](../configs/research/vla-monitor.json)管理指标分组、默认曲线、训练解释器和可选配方。[微调参数手册](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.zh-CN.md)解释数据摘要、切分、输入形状和适配器参数。[评测手册](robot-benchmarks.zh-CN.md)解释任务、仿真步数、相机和各项指标的分母。

研究主机上每次运行保存在 `/opt/dozo/current/var/dozo/vla/runs/<run-id>/`。在作业详情可以查看当次参数、数据清单、逐步指标、保留集预测及评测结果。配置快照保留提交时的指标定义。使用检查点评测前，服务会核对父作业以及适配器文件摘要。GPU 已被占用、配置过期或基础权重尚未验证时，服务会说明原因。工作进程在归档前退出的作业显示为中断，重新提交会生成独立记录。原有数值模型的 CPU 训练和历史作业也可以在同一页面查看。

页面借鉴了[小米 MiMo](https://mimo.xiaomi.com/rl/) 的概览、指标分组和图表详情。机器人策略及仿真任务分别来自 [OpenVLA](https://github.com/openvla/openvla) 和 [LIBERO](https://libero-project.github.io/main.html)。

[English](training-benchmarks.en.md)

## 管理检查点

打开 **Checkpoints** 可查看全部 CPU 模型和 OpenVLA 检查点，包括已超出最近作业列表的模型。可以按训练配方、标签、收藏和评测状态筛选，按保存时间、名称或大小排序。**Performance** 显示该检查点最近一次已保存评测的主指标及其基准。没有评测的检查点显示标注为 **Training** 的训练指标，或显示 **Not evaluated**。点击检查点名称可打开其详情页，例如 `/workbench/?checkpoint=<id>#checkpoints`。详情页显示最近一次评测、在这份权重上运行的全部评测、起始的公开权重或父检查点、训练数据与训练运行、训练指标以及每个文件的大小。详情页上的 **Run benchmark** 会为该检查点打开评测对话框。训练运行或评测也有独立页面，地址为 `/workbench/?view=runs&run=<id>#training`。**Manage** 用于编辑标签以及移入或移出回收站。LoRA 适配器的总大小包含配置和归一化文件，7B 基础模型单独存储。

通过 **Save tags** 将标签和收藏保存到 Simulation Computer。如果其他人同时修改了记录，点击 **Load latest** 加载最新版本。**Move to Trash** 会隐藏权重下载，并阻止使用该检查点开始新的微调或评测。已受理的任务和历史结果仍可查阅。在 **Trash** 里可以恢复原检查点。

若需释放无人引用的权重，在 **Trash** 打开该项，点击 **Delete weights permanently**，核对大小，输入完整的检查点 ID。永久删除后，可在 **Deletion history** 查看原 ID、文件数量、已删除的逻辑字节和指标。子训练运行或评测对父模型有依赖时，页面会显示阻止删除的运行 ID。适配器包中存在共享硬链接或额外文件也会阻止删除。CPU 模型以 SQLite JSON 存储，释放的数据库空间可被后续写入复用。适配器删除会移除归档清单里的权重包文件。数据库分配、压缩和文件系统快照会影响磁盘可用容量。

目录读取使用 `GET /api/training/checkpoints`。写入使用 `PUT /api/training/checkpoints/<id>`，工作空间编辑者和平台管理员可提交修改。浏览器发送同源 `Origin`、`X-Workcell-Action: train` 和目录返回的研究配置版本 `X-Dozo-Config`。请求体带上打开页面时的权重 `digest` 和标签 `revision`，另传 `changes`，或在永久删除时传 `action: "purge"`、完整 ID `confirmation` 和整数 `bytes`。旧版本会收到 HTTP 409，下载前服务会校验归档内容。
