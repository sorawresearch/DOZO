# 快速入门

DOZO：面向物理人工智能研究的开源平台。这个浏览器工作台是它的操作界面。登录后先选工作区。工作台默认打开 **Home**，底部 **User guide** 会打开当前页面对应的章节。可以按主题浏览、全文搜索，也可以切换中英文。

## Home

DOZO 不规定固定路线。从你的工作起点开始，任何页面都可以直接从侧边栏打开。Home 标题下的 **Build a scene**、**Prepare data**、**Train a policy** 和 **Evaluate** 分别打开对应页面，有 workcell 权限的账户还会看到 **Inspect workcell**。这些是 Home 上仅有的快捷入口，各领域的用途见侧边栏底部的 **Getting started**。

Home 是一个由小组件（widget）组成的仪表盘，小组件按分区组织。小组件读取你当前选择的工作区。布局属于你的账户，保存在 Simulation Computer 上，因此换一个浏览器或另一台电脑也会跟着你。每个已登录账户，无论只读成员还是编辑者，都各自安排自己的 Home，任何人都看不到也改不了其他账户的布局。

每个分区显示标题和其中的小组件数量。分区内的小组件按顺序填满网格，较小的小组件会上移，填补较大小组件旁边的空位。仍在读取的小组件显示占位图形。读取失败的小组件显示 **Could not be read**，Home 的其余部分照常工作。暂时没有内容的小组件用一句话说明，并给出一个操作，例如 **Run a scene**。这样的小组件，或列表只有一行的小组件，只占一行网格高度，而不是两行。大多数小组件可以通过标题栏中的 **View all** 打开对应页面。

### 默认布局

在你保存布局之前，Home 显示与你角色对应的默认布局。平台管理员使用管理员默认布局，其他所有账户使用成员默认布局。各分区按下表顺序从上到下排列。

| 分区 | 成员 | 管理员 |
| --- | --- | --- |
| **Activity** | Running work L、Recent runs M、Notifications M | Running work L、Notifications M、Recent runs M |
| **Compute** | 不显示 | GPU M、Machines M |
| **Results** | Checkpoints M、Benchmark results M、Datasets M、GPU M | Checkpoints M、Benchmark results M、Datasets L |
| **Get started** | Next step L | Next step L |

使用默认布局时，如果工作区还没有任何运行、场景录制、数据集版本或 checkpoint，**Get started** 会移到最前面；一旦有了其中任何一项，它就移到最后。这些读取仍在进行或读取失败时，各分区保持原位，页面不会跳动。你保存过的布局始终按保存的样子显示。如果无法读取你的布局，Home 会显示默认布局，并在上方提示 **Your Home layout could not be read. Showing the default.** 没有启用账户的安装显示管理员默认布局，也不提供 **Customize**。

### 小组件与尺寸

每个小组件有三种尺寸，内容随尺寸变化。**S** 占一列一行，显示一个数字和一行说明。**M** 占两列两行，显示一个简短列表。**L** 占满整行宽度和两行，显示表格或图表。窗口较宽时 Home 有四列。窗口较窄时只有两列，M 和 L 都占满整行。在手机上只有一列，L 小组件显示 M 的内容。

| 小组件 | S | M | L |
| --- | --- | --- | --- |
| **Running work** | 本工作区正在运行或排队的作业数，以及占用的 GPU | 最多四个作业及其状态和进度 | 作业、类型、状态、进度、机器和开始时间 |
| **Recent runs** | 运行数和最近一次运行的时间 | 最近四次运行及其状态和时间 | 最近的运行及其仿真器、状态、结果和更新时间 |
| **Notifications** | 未读通知数 | 最近五条事件 | 最近十条事件及其详情 |
| **Datasets** | 版本数和最新版本 | 最新四个版本及其运行数和样本数 | 名称、版本、运行数、样本数、训练与验证划分、创建时间 |
| **Checkpoints** | 不在回收站中的 checkpoint 数和最新的标签 | 最新四个，每个附带最新的 benchmark 结果（suite 和得分） | 标签、类型、数据集、最新结果和保存时间 |
| **Benchmark results** | 最新结果的得分、suite 和 checkpoint | 在最新结果所属的 suite 中，表现最好的四个 checkpoint | 最近的结果（checkpoint、suite、得分、episode 数和保存时间），以及最新结果所属 suite 中迄今最佳得分的变化 |
| **Next step** | 建议步骤的按钮 | 原因和按钮 | 四个阶段及其状态，然后是原因和按钮 |
| **This workspace** | 记录总数 | 四个计数 | 四个格子及其说明行 |
| **GPU** | Simulation Computer 上最忙的 GPU 的利用率和显存 | 每块 GPU 的利用率和显存，以及最近一小时的利用率 | 每块 GPU，以及最近一小时利用率和显存的图表 |
| **Machines** | 在线机器数和机器总数 | 每台机器及其状态和最忙的 GPU | 机器、类型、状态、GPU、作业和最近一次上报 |

**Running work** 列出本工作区中正在运行、正在启动或排队的作业。其他工作区的作业从不列出。在 S 尺寸下只统计它们的数量，例如 **2 more in other workspaces**，因为它们占用着 GPU。没有运行或排队的作业时，小组件只用一行说明，点击 **Open Jobs** 可打开全部作业列表。

**Recent runs** 需要 MuJoCo Studio 组件。未安装时小组件会说明这一点，点击 **Open Components** 打开 **Settings → Components**。如果工作区有场景录制但还没有仿真运行，小组件显示场景录制的数量。

**Notifications** 读取你的通知。打开一条事件会跳转到它的链接，但不会把它标为已读。

**Checkpoints** 和 **Benchmark results** 不包括回收站中的 checkpoint。首页只比较评测套件、协议版本和主指标相同的结果。π0.5 在 LIBERO 留出动作上的平移 RMSE 使用控制器原生单位，越低越好。离线任务的 token 准确率和有已完成 episode 的任务成功率越高越好。缺失的得分显示 **—**，不参与排名。

**This workspace** 统计已有内容：运行和场景录制、数据集版本、不在回收站中的 checkpoint，以及有 benchmark 结果的 checkpoint。每个格子打开对应页面。读取失败的计数显示 **Could not be read**。默认布局都不包含它，需要时用 **Add widget** 添加。

**GPU** 显示 Simulation Computer 的 GPU。**Machines** 列出在 Compute 中登记的所有机器，暂停或登记机器请到 Compute 页面操作。

### Next step

**Next step** 根据工作区已有记录给出建议。完成一次物理预览就会增加场景录制计数。如果工作区只有预览，点击 **Record demonstrations** 会重新打开最近一次完成预览的场景，供你录制训练示范。当 **Demonstrations** 运行完成且录制清单已有 SHA-256 摘要时，点击 **Start a training run** 可进入场景训练表单。如果工作区已有数值数据集版本，训练建议会打开最新版本。

训练完成后，Home 会建议到 **Training → Metrics** 查看状态动力学模型的曲线，或到 **Benchmarks** 评测微调后的策略。**Compare checkpoints** 页面需要两个微调后的策略。只读成员看到的是 **Open** 加页面名，因为这一步需要编辑者启动。计数仍在读取或读取失败时，小组件会说明原因，暂不给出建议。

- **对比训练曲线。** 在 **Manage runs** 选中数值作业，点击 **Compare in Metrics**。工作区只有状态动力学模型时，Home 的 **Benchmark results** 也提供这个入口。另一次运行使用相同配方和数据集版本时，页面会显示 **Compare** 选择框。要创建这样的运行，请在 **Manage runs** 点击 **New numerical job**，沿用这两项设置。
- **测试预测。** 打开 [Checkpoints](/workbench/#checkpoints)，在已完成训练且支持推理的动力学模型名称下点击 **Test predictions**。选择录制来源和状态转换索引，点击 **Predict next state**，按表中单位比较预测值 **Predicted** 和下一时刻实测值 **Measured next**。也可以通过 **Manage → Run inference** 打开同一个窗口。

### 自定义 Home

在 Home 标题栏中选择 **Customize**，即可编辑布局的草稿。标题栏随后显示 **Add section**、**Reset to default**、**Cancel** 和 **Done**。分区和小组件显示虚线边框，在完成编辑之前，小组件里的链接不会响应。手机上的控件相同，拖动也可以用触摸完成。

每个小组件的标题栏显示一个移动手柄、包含 **S**、**M**、**L** 的尺寸切换，以及移除该小组件的按钮。每个分区的标题栏把标题显示为文本框，并显示上移、下移和删除分区的按钮，以及 **Add widget**。**Add widget** 列出还不在 Home 上的小组件，每个附带一行说明它显示的内容。选中的小组件以 M 尺寸加到该分区末尾。每个小组件在 Home 上最多出现一次。**Add section** 在末尾添加 **New section**。Home 最多容纳 12 个分区，分区标题最多 40 个字符。只要有分区没有标题，**Done** 就不可用。删除分区后，其中的小组件回到 **Add widget** 列表中。

用鼠标或手指移动小组件时，拖动它的移动手柄。经过另一个小组件时，被拖动的小组件占据那个位置，其他小组件随之让位。经过某个分区的标题栏，或另一个分区的空白区域时，它加到那个分区的末尾。松开即放下。拖动过程中按 **Escape**，小组件回到开始拖动时的位置。

用键盘移动小组件时，先让它的移动手柄获得焦点，再按下列按键：

| 按键 | 小组件的移动 |
| --- | --- |
| **Left arrow** 或 **Up arrow** | 前移一位。已在分区第一位时，移到上一个分区的末尾。 |
| **Right arrow** 或 **Down arrow** | 后移一位。已在分区最后一位时，移到下一个分区的开头。 |
| **Home** | 移到所在分区的开头 |
| **End** | 移到所在分区的末尾 |

焦点始终留在手柄上，屏幕阅读器会播报新的位置，例如“Running work, Activity, position 2 of 3”。键盘和屏幕阅读器遵循保存的顺序；当较小的小组件填补空位时，这个顺序可能与画面上的顺序略有不同。

**Done** 把草稿保存到你的账户并退出编辑模式。如果没有任何改动，就不保存。**Cancel** 放弃草稿；带着未保存的改动离开 Home 时，会询问是否放弃这些改动。**Reset to default** 把草稿替换为你角色的默认布局，顺序与 Home 显示时一致。按下 **Done** 后，Home 重新跟随角色默认布局，包括会移动位置的 **Get started** 分区，以及今后对默认布局的任何调整。

如果在本页面读取布局之后，有人从另一个窗口或浏览器保存了你的布局，**Done** 不会覆盖那次保存。Home 会显示 **Home changed in another window.** 和 **Reload**。**Reload** 显示已保存的布局并退出编辑模式，你可以在此基础上重新自定义。

### 侧边栏

侧边栏按领域分为 **Simulation**、**Data**、**Training**、**Evaluation**、**Workcell**、**Loops** 和 **Platform**，各组页面都可直接打开。**Platform → Jobs** 在一张表中列出本工作区的仿真运行、场景录制、训练运行和评测。手机端点 **Menu** 可查看同一份列表，也可以用 **Search** 直接查找页面。

在 **Simulation** 组，运行任务选 **Simulation**，搭建场景选 [Scene editor](/workbench/?studio=scene#simulation)，查看结果选 **Run history**。**Data**、**Training** 和 **Evaluation** 组也用同样的方式切换页面。进入页面后，可用页内标签切换视图，例如在 **Model arena** 中选择 **Leaderboards**。

窗口变大时，多出的空间留给页面内容。桌面窗口较小时，文字、控件和侧边栏一起缩小一档。

**Loops** 列出已安装的 World transfer、Studies 和 RSI。**World transfer** 是独立页面，在当前场景草稿之上显示步骤进度；点击 **Back to scene editor** 回到草稿。只有具备 workcell 权限的账户才能看到 Workcell 分组。没有连接 Onboard Computer 的安装中，该分组名为 **Monitoring**，包含 Monitoring 和 Hardware 两个页面，Monitoring 显示 Simulation Computer 的运行曲线。其他账户看不到相机和机械臂页面。

## 平台、Simulation Computer 和设备站

```mermaid
flowchart TD
    Browser[Workbench in your browser] --> Gateway[Simulation Computer and access gateway]
    Gateway --> Store[Workspace records and artifacts]
    Gateway --> GPU[Simulation and training workers]
    Gateway --> Monitor[Onboard Computer telemetry]
    Monitor --> Sensors[Camera and arm controllers]
    GPU --> Store
```

Simulation Computer 提供工作台并记录研究作业。Onboard Computer 上报设备连接状态和采样时间，调试完成后也可以运行部署的试验。即使工作站离线，仍可查看已保存的研究结果。仿真机械臂与实体机械臂各自维护状态。

## 完成基本设置

点击侧边栏底部的 **Getting started**。**What each area is for** 介绍侧边栏各分组的用途，并链接到其中的页面。**Common paths** 列出评测 checkpoint、比较模型、构建数据集、训练策略、运行研究和使用助手等常见路径的入口。平台管理员，以及未启用账户的安装中的操作者，还会看到 **Finish the basic setup**，用于检查账户和可选功能。如果管理员尚未启用双重验证，Home 会显示 **1 setup step left**。个人工作区无需本地 GPU、助手提供商或其他成员就能运行 CPU 作业。

| 步骤 | 完成条件 | 位置 |
| --- | --- | --- |
| **Turn on two-step verification** | 登录时账户要求输入验证器应用中的验证码。 | [Account & access](/workbench/#access) |
| **Simulation Computer reports its GPUs (optional)** | Simulation Computer 至少列出一块 GPU。 | [Compute](/workbench/#compute) |
| **Turn on a research assistant provider (optional)** | 工作区至少开启了一个已验证的提供商。只有安装了助手才会检查这一项。 | [Research assistant](/workbench/?view=settings#assistant) |
| **Create a workspace and invite a member (optional)** | 某个工作区直接或通过团队授权给一个已启用的非管理员账户。只有管理员看到这一项。 | [Account & access](/workbench/#access) |
| **Connect an Onboard Computer (optional)** | 站点配置中已配置 Onboard Computer。 | [空间视图、相机与标定](workcell.zh-CN.md) |

某项检查暂时无法给出结果时（例如服务正在重启），该项显示 **Unavailable**。只有打开清单时才检查这些可选项。

## 没有 Onboard Computer 时的监控

安装可以不连接 Onboard Computer。此时侧边栏把 **Monitoring** 和 **Hardware** 放在同一个 **Monitoring** 分组中。Monitoring 默认显示 Simulation Computer 的利用率（CPU、GPU 和内存）、显存、网络和磁盘曲线。Spatial 或深度相机书签会打开 Monitoring。设备列表只显示 Simulation Computer 和已配置的设备，不会出现状态为 **Unknown** 的相机或机械臂。**Hardware → Status** 说明如何连接 Onboard Computer，工作台也不会向它发送请求。接入工作站时，将 `STATION_IPV4` 设为工作站的 IPv4 地址，在源码目录中运行清单所示的设置命令，并按需绑定相机和机械臂。将更新后的私有配置 `configs/project/site.local.json` 安装到各相关主机，验证配置并重启相关服务。升级时会保留主机上已有的配置。

## 开启助手提供商

所有提供商默认关闭。编辑者在 [Research assistant → Settings](/workbench/?view=settings#assistant) 中验证后开启：

- **API providers**：保存一个能列出模型的密钥，开关随即可用。
- **Local**：在所选地址启动模型服务，服务应答期间开关可用。
- **Subscription plans**：站点管理员在 Claude Code 或 Codex 卡片的 **Who may use it** 中向你的账户开放该套餐，且该工具已在 Simulation Computer 上安装并登录。

关闭提供商不需要验证。升级前已开启的提供商保持开启。

## 从一个场景走完整个实验

```mermaid
flowchart LR
    Scene[Save a scene] --> Preview[Preview physics]
    Preview --> Record[Record demonstrations]
    Record --> Train[Train on recorded episodes]
    Train --> Eval[Evaluate a checkpoint]
    Eval --> Review[Review replay and evidence]
    Review --> Station[Optional supervised station trial]
```

1. 打开 [Scene editor](/workbench/?studio=scene#simulation)，放置机器人和物体，保存场景版本。在 **Scene simulation** 中选择 **Preview**，点击 **Run simulation** 检查布局。即使 [Simulation](/workbench/#simulation) 的内置示例提示 **This method needs a vision model**，仍可在场景编辑器预览场景和录制示范。Simulation Computer 没有可用的 CUDA GPU 时，**Run simulation** 保持禁用，并在旁边说明原因。详见[搭建并运行场景](../scene-studio.zh-CN.md)。
2. 选择 **Demonstrations**，选定机器人和任务，再次点击 **Run simulation**。查看回放，并确认训练集和验证集都有录制帧。
3. 打开 [Training → Manage runs](/workbench/?view=runs&launch=scene#training)，或使用场景编辑器内的 **Train from demonstrations**。选择录制、兼容的训练配方和 GPU，提交作业并保留其 ID、训练指标和输出检查点。
4. 在 [Benchmarks](/workbench/#benchmarks) 或场景编辑器选择该检查点与兼容评测协议。按相同的场景版本与协议比较结果。判断抓取成功时，应同时检查回放和任务定义的测量结果。
5. 重新打开 [Run history](/workbench/#runs) 和对应的训练运行，核对配置、每次尝试、结果和产物文件。[实验记录与回放](../experiment-records.zh-CN.md)说明如何识别缺失或不完整的证据。

需要对比同一策略在多种布局下的表现并管理真机证据时，参阅[世界迁移操作指南](../world-transfer.zh-CN.md)。

### 按训练目标选择数据来源

| 训练目标 | 操作入口 |
| --- | --- |
| 场景策略 | 直接使用已完成的 **Demonstrations** 录制。**Preview** 用于检查物理效果，不生成训练片段。 |
| 数值状态预测 | 在 [Datasets](/workbench/#data) 中选择同一数据通道下符合要求的运行，创建数据集版本，核对划分后开始[数值训练](../data-training.zh-CN.md)。 |
| 已发布的基础模型 | 通过 [Hugging Face imports](/workbench/?tab=hub&import=dataset#integrations) 导入兼容数据集。在 [Foundation models](/workbench/?view=foundation#training) 中选择训练阶段和模型，再[注册数据集](../foundation-training.zh-CN.md)。 |

如果内置示例提示 **This method needs a vision model**，可先在 **Datasets → Create dataset** 查看工作区内符合要求的历史录制。所有内置示例（包括 Open-jaw control）都用视觉模型定位方块。场景编辑器的示范片段和它自己的 Open-jaw 运行不需要模型，示范片段直接用于场景策略训练。若需要录制新的数值轨迹，请联系站点管理员，在[智能体策略配置](../site-setup.zh-CN.md)（`policy.local.json`）中指定视觉模型并重启研究服务。随后在 MuJoCo 或 Isaac Sim 中运行 **Yellow cube grasp**，待录制完成后选择 **Create dataset from run**。

## 找到可以引用的结果

在 [Model Arena](/workbench/#arena) 找到模型与评测项目。打开分数来源，核对协议、指标和数据划分。导入论文时保留具体版本、表格或页码。操作见[模型榜单、论文与结果提交](../arena-ingestion.zh-CN.md)。要解释当前页或起草工作区脚本，可以使用[科研助手](../research-assistant.zh-CN.md)。

## 页面无法打开时

无法打开的页面会说明发生了什么、该怎么做，以及哪些数据不受影响。页面旁有一段实验室机械臂的小动画演示当前情况；**Copy details** 会复制地址、时间和错误信息，方便发给管理员。

| 看到的标题 | 含义 | 处理方式 |
| --- | --- | --- |
| **This page isn’t on the table**（404） | 地址不对应任何页面，链接可能已过时。 | 点击 **Go back**，或从侧栏选择页面。 |
| **Workcell access required**（403） | 实时相机和机械臂遥测需要工作站工作区权限。 | 联系工作区编辑者或平台管理员，或打开 **Account & access**。 |
| **This page could not open** | 页面绘制时出错，没有修改任何数据。 | 点击 **Try again**；如果反复出现，把复制的详情发给管理员。 |
| **Your session ended**（401） | 会话已过期，或被管理员退出。自己主动退出时会直接进入登录页。 | 点击 **Sign in again**。 |
| **DOZO can’t reach the Simulation Computer** | 研究网关没有响应，例如正在重启。 | 页面每 15 秒自动重试；点击 **Retry connection** 立即重试。 |

开启“减少动态效果”或设备不支持 WebGL 时，页面显示静态图片而不是动画。管理员可以在任意工作台地址后加 `?error-preview=notFound`、`serverError`、`forbidden`、`offline`、`signedOut` 或 `updating` 查看各个错误页。
