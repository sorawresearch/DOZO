# 从仿真记录到训练模型

DOZO 可以直接在 Simulation Computer 上用仿真器保存的测量值训练两种数值动力学模型。你可以在同一个工作台选取源实验、查看模型实际读到的数据、固定数据版本、训练和下载权重。训练读取已保存的文件，期间不需要启动仿真器、相机或机械臂。[打开数据页](/workbench/#data) · [打开训练页](/workbench/#training) · [English guide](data-training.en.md)

本页数字为随附配置的示例。网页使用当前部署的[研究配置](research-config.zh-CN.md)。

## 建立数据集，检查每一条记录的含义

在 **Datasets** 选择 **Data channel** 后，每个数据集会显示该通道内的最新版本和较早版本。汇总仍统计整个工作区。点 **Create dataset** 会预选当前通道，可以改选。从指定来源或已有版本创建时，通道固定。**Grasp telemetry** 使用 MuJoCo 或 Isaac Sim 中已完成的黄方块抓取轨迹。**Joint control** 使用已完成且记录了关节指令和机械臂实测状态的 RoboDojo 运行。

数据集保存前，草稿保留在当前页面。修改名称、所选来源或划分方案后离开，页面会要求确认。取消跳转即可继续编辑。手机端每条来源会同时显示任务、运行结果和选择框。

1. 在 **Simulation** 中选中一条已完成且具备有效数据通道的实验，点 **Create dataset from run**，数据页会自动选中它和相应通道。也可以打开 **Datasets → Create dataset**，输入名称，例如 `Yellow cube contacts`。选择一个数据通道，再选择 1–256 个互不重复、已结束的源实验。如果研究夹爪何时失去接触，应同时纳入抓取失败的实验。操作员可以保存版本，查看者可以浏览和下载。
2. 点击 **Save version**。把生成的版本 ID 和摘要记入实验记录。使用 **Version details → New version** 时，选择这个版本需要的全部实验。同名且数据内容完全相同的重复提交会返回原版本；更改来源后会产生可独立访问的新版本。
3. 在 **Samples** 查状态转移，在 **Sources** 查实验 ID、训练/验证划分和原始文件，在 **Version details → Channel schema** 对照分量顺序与单位，在 **Version changes** 对照上一版本的变化。在 **Version details** 内下载 **Manifest** 可以留存来源，**Download JSONL** 可以导出训练和验证样本。每行都标明对应的实验和划分。
4. 点击实验 ID 可以查看仿真归档和回放。原实验移入回收站后，数据版本的 **Native data** 和 **Result** 仍可下载。RGB 图像与回放视频保存在仿真归档中，需要单独备份。

在 **Samples** 中选择一条实验，翻页或跳到指定页，悬停查看某个具名信号，打开 **Transition values** 并展开一行，就能逐维对照测量值与已执行的目标。**Episodes** 列出每条源实验的相机画面或回放；**Pairs** 把一条训练样本拆成观测与指令、记录的动作、下一帧观测来展示。

### 标注轨迹与设置数据增强配方

**Annotation** 为某个版本的轨迹打标签：指令、结果、质量、标签、备注、时间轴上的子任务分段，以及在画面上按关键帧绘制的框。快捷键：←/→ 逐帧，Space 播放，B 画框，S 切分段，K 关键帧，⌘↵ 保存并跳到下一条。标签属于该版本；由它创建下一个版本时，录制内容未变的实验会沿用标签，新增或变化的实验从未标注开始。**Export labels** 导出 JSON。

**Augmentation** 为每个版本保存一份配方：图像裁剪、色彩扰动、相机平移和噪声，关节目标噪声，时间步长抽取，以及人工审核过的指令改写。预览直接作用于真实画面。镜像和背景随机化会被拒绝：本工作单元两台机械臂底座不对称，实验也没有分割掩码。预览图由浏览器渲染，**Save recipe** 将参数保存在对应数据集版本中。CPU 动力学训练运行在元数据中记录配方，训练时使用原始数值状态转移。OpenVLA 读取固定版本的 LIBERO 示范或 Scene editor 的 RGB 图像与动作轨迹。目前两类加载器都直接使用源数据。**Train on this version** 打开数值训练表单。若要用增强图像训练或导出生成的样本，还需接入相应的数据生成或加载步骤。两个页面都需要操作员权限才能保存。[标签与配方](../dozo/data/annotations.py)

| 数据通道 | 单条样本的输入 | 预测目标及含义 |
| --- | --- | --- |
| `grasp-telemetry-v1` | 来自 Isaac Sim 或 MuJoCo 的 `yellow_cube_grasp`。依次记录方块抬升高度（毫米）、接触手指垫数量（0–2）、是否接触桌面（0/1），组成 `state[3]`。`dt_s` 是相邻保存帧之间的秒数。 | 下一保存帧的 `next_state[3]`。抬升 0 毫米表示方块处于初始高度。这个通道记录抓取接触变化，没有机械臂控制指令。 |
| `robodojo-joint-control-v1` | `state[14]`、`action[14]`、`dt_s`。向量的前七个分量是左臂六个关节角（弧度）和归一化夹爪开度，后七个分量按相同顺序记录右臂。 | 执行一个原生控制步后的 `next_state[14]`。状态使用实测关节和夹爪开度，动作使用该步实际施加的目标指令。同一动作序列的若干指令可以来自更早的一次观测。 |

两个通道均使用仿真时钟。抓取通道按原字节保存轨迹。RoboDojo 的原始下载是 JSONL，每条记录保存相对路径 `path` 和原文件文本 `raw`，可追溯原生结束结果、状态、指令与仿真时间。单独的 **Result** 下载归档的外层结果。缺少实测夹爪开度、时间异常、实验 ID 或步号错位时，创建版本会报告原因。实测开度不会用目标开度补齐。[抓取适配器](../dozo/data/trajectory.py) · [双臂适配器](../dozo/data/joint_control.py)

**训练组与验证组。** 在 **Datasets → Create dataset** 中，给同次采集的记录填写同一个会话标签。实录会话 ID 优先，同一投影内容的多个副本始终同组。验证比例作用于独立组；检查器展示状态转移数，因此长短不同的记录会影响最终比例。扩展已有版本时，旧组保留原划分。检查器显示拆分方案 ID 与会话标签。需要另开实验时，在拆分方案中选择 **Start a split plan with a new seed** 并输入另一个整数，新版本会沿用会话标签并保存自己的方案 ID。

API 可用 `split_from` 指定同工作区的父版本，用 `split_groups` 按选中的 run ID 声明采集组，或单独传入 0 到 2147483647 的整数 `split_seed` 开始新方案。若新分组试图合并原训练组与验证组，系统会拒绝。历史版本继续使用其原有摘要和划分，只有一个独立组时仅提供训练数据。

在 **Version details → Download pinned labels** 下载发布时固化的标签，文件 SHA-256 与页面显示的摘要一致。**Annotation → Export labels** 导出当前草稿库中已保存的最新标注。继承标签要求原生记录、数值通道和最终结果三者的字节摘要均保持一致。另一位操作员在你编辑期间保存增强配方时，页面保留你的草稿。点击 **Discard draft and load saved recipe** 可切换到对方已保存的版本。

## 训练、微调与判断结果

在 **Manage runs** 中打开 **New numerical job**。工作区默认数值配方可用且与所选数据集的通道匹配时，表单会预选该配方。其他情况下，提交前需手动选择。例如，默认配方为 **Measured-state dynamics** 时，使用关节控制数据版本需要手动选择 **Action-conditioned joint dynamics**。从检查点打开 **Fine-tune** 会沿用原配方。

提交前请核对数据版本和配方。带着修改离开训练表单时会要求确认。**Archive unavailable** 表示原始配置无法验证，其他任务仍可继续。恢复该次运行记录的准确配置后，再重试或使用相应权重。

从数据版本打开训练后，点击 **Cancel** 或 **Back to dataset version** 可返回原版本及原标签页（包括 **Sources**）。新来源行上的 **On save** 表示保存版本时统计转移数量，**Unversioned** 表示此运行尚未纳入版本。数值训练结束后，使用 **Log → Download log (JSON)** 保存事件和逐轮指标，使用 **Run details → Download checkpoint** 下载权重。

点击 **Train on this version**，或在已完成的作业上点 **Fine-tune**，会打开 **Training → Manage runs** 下的启动页。选择版本、训练配方和初始化方式，在 **Training parameters** 设定轮数和学习率，然后点击 **Queue job**。排队后可以查看学习曲线和日志。**Run details** 可追溯数据版本、设置版本和父检查点，并提供权重下载，**Recipes** 可查看算法目录。一次训练历史由一个 Job ID 标识。

| 选项 | 含义与示例 |
| --- | --- |
| Recipe | **Measured-state dynamics** 读取三维抓取数据。**Action-conditioned joint dynamics** 读取十四维 RoboDojo 数据。两者从零训练时运行在 CPU 上，微调时运行在 CUDA 上。 |
| Initialization | **Train from scratch** 从零权重开始，最初的预测是延续当前状态。**Fine-tune checkpoint** 载入已完成且配方和模型结构兼容的作业权重。新作业记录父作业 ID，并从自己的第一个 epoch 开始。 |
| Epochs | 1–500 的整数，默认 12。每个 epoch 用全部训练状态转移计算一次梯度更新。首次可用 12。 |
| Learning rate | 取值 (0,1]，控制按特征协方差约束的步长比例。新建作业默认 0.03，从已完成作业的 Fine-tune 按钮进入时预填 0.01。比较 0.03 和 0.1 时应保持数据版本、轮数和初始化相同。 |
| Worker processes | 服务默认启动两个工作进程。数值模型微调取得共用 GPU 锁后，在 CUDA 解释器中执行优化与验证。通过 `training.workers` 修改共用上限。 |
| API 的 Request ID | 可选的幂等键，允许 1–96 个字母、数字、点、下划线或连字符。相同键及配置返回已有作业，更改配置时使用新键。 |

工作进程顺序读取一次数据，每个分块最多 256 行，使用 NumPy 以 float64 精度分别累积训练集和验证集的统计量。模型拟合从当前状态到下一状态的归一化增量。抓取模型的三个分量分别以 100 毫米、2 个指垫和 1 个接触标记归一化，时间尺度为 0.1 秒。双臂模型使用原生关节角和开度单位，时间尺度为 0.04 秒。包含偏置和时间特征后，两种权重的形状分别为 `[3,5]` 和 `[14,30]`。损失是归一化预测分量的均方误差。将验证损失与 **validation persistence loss** 比较，后者是直接用当前状态预测下一状态的误差。验证集为空时损失为 null。更低的损失表示单步数值预测更准确。判断方块是否真的抓起，应查看仿真原生结果和接触回放。[模型公式](../dozo/robot_learning/world_models/residual_linear/residual_linear_dynamics.py) · [工作进程](../dozo/training/worker.py)

**Cancel** 可以取消排队中或运行中的作业。**Retry** 将失败或取消的作业重新入队，并从最后一个已提交的 epoch 继续。进程异常退出后，其他工作进程可在 30 秒租约到期后接手。

微调前和读取检查点时，DOZO 会把验证轨迹与父作业及所有祖先的训练集逐一比对。只要通道 SHA-256 相同，或记录的采集会话相同，系统就会阻止复用。即使新划分方案将同一次采集中的另一条轨迹分到验证集，也会触发检查。同一工作区的同一数据集内，手填的会话标签相同也会阻止复用。独立采集应使用不同标签。旧清单缺少会话信息时，系统只能比对通道哈希。遇到冲突时，请核对各代作业固定的版本清单，选取独立验证数据或重新从零训练。

新建微调作业需要 CUDA。从零拟合数值模型使用 CPU；选择已有检查点微调时，梯度更新和验证都在 GPU 上执行。GPU 不可用时页面显示原因。作业获准进入队列后若 GPU 被其他任务抢先占用，会等待共用的 GPU 锁。作业和检查点都记录实际计算设备，旧数值作业保留 CPU 记录。数值模型每个 epoch 的指标、写入时间和检查点在同一事务保存到 `var/dozo/training/queue.sqlite3`。OpenVLA 每个优化步的指标和 UTC 时间写入 `var/dozo/vla/runs/<id>/metrics.jsonl`，完成时保存文件摘要。关掉网页后，重新打开 **Training → Manage runs** 或该作业的链接即可查看历史。旧作业缺少逐步时间的字段保留原状。

## 在 Python 中读取相同数据

在研究主机上执行以下命令查看实际版本 ID。第二个示例使用 PyTorch，需要在你自己的训练解释器中安装它。从零拟合数值模型使用研究环境自带的 NumPy，数值模型微调与 OpenVLA 使用同一套 CUDA PyTorch 环境。

```bash
cd /opt/dozo/current/runtime
.venv/bin/python - <<'PY'
from dozo.data import DatasetStore
store = DatasetStore("/opt/dozo/current")
for version in store.list():
    print(version["id"], version["name"], version["channel"], version["splits"])
PY
```

张量示例在现有 Isaac 容器中运行。在研究主机上，`/opt/dozo/current/bin/dozo-container -` 可从标准输入接收 Python 代码，容器内的部署目录是 `/opt/dozo/current`。

```python
from dozo.data import DatasetStore
from dozo.data.torch_loader import make_dataloader

root = "/opt/dozo/current"  # Deployment mount inside the Isaac container
version_id = "ds-REPLACE_WITH_THE_VERSION_ID"
store = DatasetStore(root)
print(store.verify(version_id))  # Recompute the pinned object hashes to check integrity
row = next(store.samples(version_id, split="train"))
loader = make_dataloader(root, version_id, split="train", batch_size=64,
                         workers=2, prefetch=2, pin_memory=False)
for batch in loader:
    print(batch["state"].shape, batch["next_state"].shape, batch["dt_s"].shape)
    break
```

返回的张量有 float32 的 `state[B,D]`、`next_state[B,D]` 和 `dt_s[B,1]`，双臂控制通道还包含 `action[B,14]`。另外保留 float64 的 `t_s[B]` 和实验 ID 列表。批大小为 1–4096，数据工作进程数为 0–32；`workers=0` 在当前进程中读取。每个工作进程的预取量为 1–8 批。若 CUDA 训练程序需要页锁定主存，可打开 `pin_memory`。分布式读取可以同时指定 `rank` 和 `world_size`，也可以使用已初始化的 PyTorch 进程组。每个源实验只分配给一个进程组成员的一个数据工作进程。各源轨迹长度不等，同步训练程序需要处理各成员批次数不等的情况。[PyTorch 数据加载器](../dozo/data/torch_loader.py)

## 持久化与扩展边界

作业详情在一次实验下统一展示指标、图和产物，可以直接查看交互曲线、回溯数据版本和父检查点。

| 方面 | 在 DOZO 中的实现 | 当前能力与扩展条件 |
| --- | --- | --- |
| 版本、数据固定、划分及来源关系 | [数据仓库](../dozo/data/store.py)按内容哈希存原始数据、实验结果和训练通道。清单不可变，发布去重，并按完整轨迹划分。 | 每个 API 进程共享四个采集线程，在写事务外解析数据。SQLite WAL 串行完成短写事务。当前适用支持硬链接和文件锁的 Linux 本地文件系统。跨服务器复制和对象存储需要新的存储后端。 |
| 版本、来源关系、作业和轨迹回放 | [数据与训练工作区](../workbench/src/research)连接样本预览、源实验回放、版本差异、学习曲线、父作业和权重下载。 | 数值样本预览、逐轨迹画面与回放、轨迹标注和数据增强配方均可使用。审批流程仍需要对应模块。 |
| 研究运行记录、检查点来源及 Torch VLA 数据接口 | [作业注册表](../dozo/training/queue.py)、工作进程租约、按轮提交的检查点、兼容性微调和分片加载器。 | 两个 CPU 配方训练数值动力学。GPU 训练工作区使用摘要固定的 LIBERO 彩色图像、指令和末端动作微调 OpenVLA。[OpenVLA 训练和任务评测](training-benchmarks.zh-CN.md) |

DOZO 当前把记录、固化、训练和微调组织为固定步骤；任意工作流图、多 GPU 调度、RLDS/LeRobot 导入以及在训练中应用数据增强配方仍待接入。

部署根目录是 `/opt/dozo/current`。数据对象位于 `var/dozo/datasets/objects/<sha256>`，版本清单位于 `var/dozo/datasets/catalog.sqlite3`，作业状态、逐轮指标和小型 JSON 检查点位于 `var/dozo/training/queue.sqlite3`。在同一时间点备份这两个目录和 `var/dozo/config`。若用文件系统快照，需要把 SQLite 当前 WAL 一并纳入；运行期间只复制主数据库文件可能漏掉已提交数据。

### 校验恢复的数据集与模型

在 **Datasets → Sources** 查看来源和摘要。文件损坏时，下载返回 HTTP 409。服务器在发送成功响应前校验即将送出的字节；即使完整导出的最后一个实验损坏，也会在发送第一行前报告错误。较大导出使用临时文件，限制内存占用。训练在提交和工作进程启动时均核验源数据、结果文件和训练样本。即使修改后的行数相同，摘要校验也会报错。

在研究主机上可以审计指定版本与检查点，将下面的 ID 换成网页中显示的值：

```bash
cd /opt/dozo/current/runtime
.venv/bin/python - ds-YOUR_VERSION train-YOUR_JOB <<'PYTHON'
from dozo.data import DatasetStore
from dozo.training import TrainingQueue
import sys
store = DatasetStore("/opt/dozo/current")
report = store.verify(sys.argv[1])
print(report)
if not report["ok"]:
    raise SystemExit(1)
model = TrainingQueue("/opt/dozo/current").checkpoint(sys.argv[2])
print(model["dataset_digest"], model["epoch"])
PYTHON
```

读取检查点会核对保存的摘要、作业身份、固定数据版本、所有祖先训练分片和验证集隔离。旧作业保留原训练参数，配置修订号可以显示为未知。首次打开第二版队列时，系统在同一事务中为历史检查点核对作业元数据并登记 SHA-256。首次登记以迁移时的内容为准；如有迁移前独立保存的摘要，可对照确认两个时间点的模型相同。若某个数据对象损坏，按报告的哈希从校验过的备份恢复；若目录或队列元数据不一致，保留故障副本，停止两个写入服务，恢复同一时间点的备份后再启动并复查。

新增通道时，在[原生读取模块](../dozo/data/native.py)旁编写带版本号的适配器，定义特征顺序、单位、来源筛选和采集校验，再注册到数据仓库。用合法和故意错位的原生记录做测试，再添加相应的训练配方和张量契约。HTTP 处理位于[研究接口](../web/research_api.py)，作业执行属于工作进程，交互组件属于工作台。新的训练算法也可以通过样本迭代器直接消费一个已有版本。


### 注册新的训练算法

在[配方注册表](../dozo/training/recipes.py)中声明一个 `TrainingRecipe`，加入 `REGISTERED`，并把相同注册表部署到 API 与 CPU 工作进程。稳定的 `id` 会进入网页配方列表和持久化作业记录。`channel` 选择兼容的数据版本。`schema` 标识检查点结构，无法兼容读取旧状态时应更改该标识。

1. 实现 `prepare(samples, checkpoint, heartbeat)`。从头训练时收到空字典，中断恢复和微调时收到已保存的检查点。恢复算法自己的参数，然后返回一个训练单轮的函数。`samples()` 每次都从固定版本打开一个新的迭代器。`samples("train")` 和 `samples("validation")` 可分别读取并重复遍历。更新参数只能使用训练集。
2. 单轮函数接收 `(epoch, learning_rate)`，返回 `(metrics, model_state)`。网页曲线读取 `train_loss`、`validation_loss`，用可序列化的有限数值表示损失，验证集为空时返回 null。工作进程补充轮数及两个集合的样本总数。迭代器在读取过程中响应退出、续租，并在完成一次遍历后核对行数。计算阶段长时间不读取数据时，应每隔几秒调用 `heartbeat()`。
3. 实现 `checkpoint_fields(model_state)`，将小型模型参数及精确恢复所需的优化器状态编码为 JSON 字段。队列统一加入作业、父作业、版本、摘要、训练分片哈希、通道、模型结构、配方、学习率和轮数。这些字段名保留给队列。模型与指标在同一事务内提交。保存大型二进制检查点需要单独的持久化文件或对象存储。

[注册接口的回归测试](../tests/test_training.py)通过真实队列训练并微调了一个分段常数高度估计器。它每轮重新读取数据，把各高度区间的估计值存成表。已部署的两种线性配方也使用此接口，只需扫描数据一次，保存的是权重矩阵。

## 测试数值模型检查点

在 **Training → Manage runs** 打开已完成的数值模型作业，点击 **Run inference**。在 **Checkpoints → Manage → Source** 也能进入同一个推理窗口。选择训练时固定的数据版本中的源轨迹，填写从 0 开始的转移序号。有验证集时，默认选中一条验证轨迹。点击 **Predict next state**，逐项对照模型预测和下一帧实测值。带符号误差为预测值减实测值，单位见表格。关节模型还会显示参与计算的实录控制指令。

打开 **Result JSON** 可保存可复算的只读链接。作业、源轨迹、序号固定，在检查点与数据仍可用时，重开链接即可得到相同结果。响应包含检查点 SHA-256 和数据集摘要。数值模型的这一步推理使用 Simulation Computer 的 CPU。OpenVLA 闭环推理使用 GPU，从对应场景的检查点面板启动。
