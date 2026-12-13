# Scene editor 场景编辑与训练手册

在 **Run history → Scene recordings** 将 **All experiments** 切换到 **Policy test**，或搜索检查点 ID、场景名、任务结果。每条策略评测记录都可打开训练曲线和回放。执行完成后仍可能显示 **Task failed**，表示模拟机器人未达到任务目标。

打开空场景，把机械臂、桌面和道具拖到需要的位置，再将保存的版本提交给 Simulation Computer 运行。编辑器内的机械臂和相机属于当前仿真。真实机械臂的安装位置、相机标定和关节反馈在工作台的 Spatial 页面查看。[English manual](scene-studio.en.md)

Simulation Computer 未安装 MuJoCo Studio 时，仍可编辑场景并保存工作区模板。启动或重复运行 MuJoCo 任务需要 Studio。可以为兼容的任务选择已安装的其他引擎，或请管理员启用 Studio。

## 录制第一次演示

用工作区编辑者账号打开 [Set up a demonstration](/workbench/?studio=scene&sceneMode=demonstrate#simulation)。在 **Asset library** 点 **RoArm-M3** 旁的加号，再点 **Save scene**。也可以打开已有机械臂的场景。点 **Set up a demonstration**，页面会跳到 **Scene simulation** 并选中 **Demonstrations**。选择兼容的仿真引擎和 **Sweep left and return** 任务，确认 **Demonstration robot** 后点 **Run simulation**。这个任务无需视觉模型。使用 Isaac Sim 或通过 GPU 渲染的 MuJoCo 时，需要空闲的 CUDA GPU。

在 **Run history → Scene recordings** 查看运行。列表为空时可直接进入录制设置。如果搜索或筛选隐藏了已有的记录，点 **Clear filters** 恢复显示。**Preview** 用来检查布局，**Demonstrations** 录制用于训练场景策略的回合数据。

## 从空地面开始

1. 在侧边栏或手机端 **Menu** 的 **Simulation** 组打开 [Scene editor](/workbench/?studio=scene#simulation)，点 **New scene**，输入名称。场景采用 Z 轴向上的世界坐标系，默认有地面。将 **Table platform** 拖到地面，再把 **RoArm-M3** 拖到桌面。触屏或键盘可直接使用资产的放置按钮，在右侧输入精确坐标。拖动空白区域环绕观察，滚轮缩放，互相遮挡的物体可从对象列表选中。
2. 放入 **Yellow cube**。要使用 NVIDIA 的真实纸箱，在 **Asset library** 选 **White corrugated box**，如有提示，先下载，再拖到桌面。通过移动、旋转、缩放手柄调整物体，或直接修改数值。位置用米，三个旋转角依次为横滚、俯仰和偏航，单位为度。位置锚点是旋转前包围盒的底面中心。机械臂以 URDF 底座为锚点，缩放固定为 1 保持关节几何尺寸。
3. 点 **Save scene**。场景为空或未命名时该按钮不可用，检查器会说明原因。变换工具旁的 **Undo** 与 **Redo**，或 Cmd/Ctrl-Z、Shift-Cmd/Ctrl-Z 和 Ctrl-Y，可以撤销或重做本草稿中的放置、变换和删除；在文本框中这些按键只编辑该文本框。用加号添加的资产会放到最近的空位，优先放在机械臂前方。以后用 **Open scene** 找回。修改摆放并保存会生成新的内容版本。每次仿真会记录场景 ID、资产来源、运行仿真的设置和所选机械臂。选中已保存的版本后可复制浏览器地址。
4. 在 **Scene simulation** 选 **Physics engine → Isaac Sim** 和 **Run → Preview**，再点 **Run simulation**。运行时查看原生渲染帧，结束后查看回放、原生场景文件和报告。自由转动编辑器视角只影响摆放时的视图，仿真录像的相机由场景范围和运行配置决定。
5. 要采集训练数据，改选 **Run → Demonstrations**，选中一台机械臂，再点 **Run simulation**。可选择默认的带种子摆动任务（机械臂向外摆动并返回）或黄色积木抓取任务。仿真器记录末端位移。其他机械臂保持各自的底座和初始姿态。采集完成后点 **Fine-tune OpenVLA**，再点 **Open training run** 看训练进度。在 **Training → Manage runs** 选该检查点，通过 **Run benchmark → Scene editor · held-out motion** 在独立保留回合上评价动作预测。[训练及评测手册](training-benchmarks.zh-CN.md)

下表是已运行场景的具体摆放。位置、旋转和缩放均按 X、Y、Z 三个分量填写。

| 资产 | 位置，米 | 旋转，度 | 缩放 |
| --- | --- | --- | --- |
| 桌面 Table platform | 0.05, 0, 0 | 0, 0, 0 | 1, 1, 1 |
| RoArm-M3 | −0.12, −0.04, 0.04 | 0, 0, 10 | 1, 1, 1 |
| 白色瓦楞纸箱 | 0.03, 0.11, 0.05 | 0, 0, 0 | 0.15, 0.15, 0.15 |
| 黄色积木 | 0.11, 0.03, 0.045 | 0, 0, 0 | 1, 1, 1 |

## 管理场景文件

点击 **Open scene** 可按文件名、文件夹或版本 ID 搜索。点文件行即可打开最新布局，点 **Details** 可以重命名、分配文件夹、标记收藏，也可从 **Version history** 打开指定版本。版本历史会显示每个快照的实际字节数。右侧 **JSON** 下载该版本的摆放坐标和资产版本记录，所引用的网格由资产缓存保存。文件信息修改后点击 **Save file details** 生效。**Save scene** 把模型和位置保存为新版本。要以当前草稿或某个历史版本继续做独立实验，点 **Save a copy** 并命名。

**Move to Trash** 把文件移出活动列表，停止接受该文件的新仿真请求。既有的仿真链接、录像、训练数据仍可打开。在 **Trash → Details → Restore file** 可恢复使用。升级前的场景没有记录父版本，因此每个旧快照单独显示为一个文件。

两人同时修改同一个文件时，后端会拒绝过期提交，并保留编辑器中的草稿。可以用 **Save a copy** 留下自己的改动，或在 **Open scene** 重新打开最新版。研究主机将文件信息和版本指针保存在 `var/dozo/scenes/files.json`，旁边的 `definitions/` 存放不可变快照，备份时请一起保存。

## 搜索并导入网上的模型

在 **Simulation → Online library** 打开在线库，也可以在场景编辑器点击 **Browse online library**。默认查询 NVIDIA 当前目录，输入其他公开 Hugging Face 数据集地址或仓库名可切换来源。搜索 `crate black` 后，进入可视区域的结果会加载该提交版本的发布者缩略图。右侧显示许可、文件数和完整包大小。打开素材库、搜索或翻页后，高亮项自动加载三维模型。点击其他行即可切换，快速浏览时只转换停留选中的模型。首次查看时可先旋转几何模型，贴图加载完成后保留当前视角。超出下载上限的模型在预览限额内仍可浏览。按住鼠标左键拖动可旋转，右键拖动可平移，滚轮可缩放。触摸屏上单指旋转、双指平移或捏合缩放。点击 **Reset preview view** 可让整个模型重新居中。缺少图像时显示资产图标。点击 **Download to library** 才会把固定版本的模型下载到 Simulation Computer，核验各文件并生成编辑器网格。看到 **In local library** 后点 **Back to editor**，即可把模型拖入任意场景，以后可直接从本地库复用。可填写提交号查询历史版本，也可通过 **Package details** 手动注册有多个入口的 USD。只读用户也能浏览和预览。右侧先显示最长边 512 像素的轻量预览图。点击 **Publisher image** 可按发布者提供的分辨率加载原图。

左侧按包名前缀分组显示当前页的资产。在列表内滚动，使用底部的 **Previous** 和 **Next** 翻页。选择其他包时，预览和详情会在原位更新。确认所选包和版本之前，下载按钮保持禁用。具有资产管理权限时，可在 **Browse dataset** 和 **Package details** 之间切换，列表位置和未完成的表单会保留。有可用详情时，**Package details** 打开当前选择的包。修改过表单后，再次打开会恢复草稿。点击 **Use selected package** 可以用当前选择替换草稿，点击 **Start blank** 可以手动填写。初始尺寸是占位值，安装时会读取 USD 模型的实际边界。

安装在线资产需要研究主机启用 OpenUSD。未启用时仍可搜索目录、查看发布者图片和缓存的三维预览，并把已安装的资产放入场景。

[在 DOZO 打开 CT 注射系统](/workbench/?studio=scene&assets=online&assetSearch=CT_injection_system_a01#simulation)。选中模型后可旋转查看原始配色、纹理位置和表面光泽。**Publisher image** 显示发布方原图，**3D view** 回到刚才的三维视角。点击 **Download to library → Back to editor** 后，可将模型拖入场景。两个视图读取同一固定版本的材质文件并使用相同的工作室灯光，保存场景时会记录对应的资产版本。

Simulation Computer 按需解析零件绑定的 USD 材质，只获取这些材质引用的图像并校验内容。网页纹理保持原图宽高比，默认最长边 1,024 像素。底色、粗糙度、金属度和法线贴图分别影响表面颜色、反光和凹凸细节。Isaac 原生仿真仍读取包内原分辨率纹理。对于 CT 的玻璃，网页将源文件指定的色调、粗糙度、透明度和折射率映射到 glTF，实际反射和透明效果取决于渲染器与灯光。

当源图像超过传输预算时，预览优先保留颜色和透明度。省略贴图、着色器无法转换或图像解码失败时，网页会标记 **Partial material preview**。如果材质文件暂时无法加载，可先查看标有 **Geometry only** 的外形，再点击 **Retry materials** 重试。

手动注册并指定缩略图的来源也可在安装前从本地资产列表预览。

在提交 `99bb6c7c1247ff3a1f63e484996336e9e35b9cf8`，NVIDIA 仓库实查有 2,919 个顶层资产包。数据集页面标注总计 518 GB，许可为 CC BY 4.0。纸箱和筐可用于摆放、遮挡及搬运实验，推车、货架和工业设施可组织仓储场景，日用物件可丰富外观。DOZO 每次只下载选中的包，保留 USD 层、材质、纹理、许可与元数据。下载器核对每个文件的 Git/LFS 摘要，并生成本地 SHA-256 清单。依赖解析和模型检查完成后才发布到本地库。[NVIDIA SimReady 数据集](https://huggingface.co/datasets/nvidia/simready-assets)

| 已实际检查的包 | 原生尺寸 X × Y × Z，米 | 导入结果 |
| --- | --- | --- |
| `box_corrugated_white_a10` | 0.4031 × 0.4092 × 0.4168 | 完整包 38,887,118 字节。原生 USD 有一个刚体和一个碰撞体。缩放到 0.15 后，边长约 6 厘米。 |

网页的预览网格从真实可见 USD 网格提取，统一为 Z 轴向上的米制坐标，使用简化材质。Isaac 打开原始 USD 文件，读取其材质和物理层。分发资产时请保留对应包的许可和署名。手动输入的初始尺寸只用于未安装时的占位，导入后使用测量值。

## Isaac Sim、MuJoCo 与 Isaac Lab 的分工

| 方案 | 在 DOZO 中的用途 |
| --- | --- |
| **Isaac Sim** | 主路径。通过 URDF 实例化有关节的 RoArm，建立静态桌面和动态积木，用 USD 引用加载下载的模型。运行报告列出每个 USD 道具的原生刚体和碰撞属性，或静态几何的处理方式。[Isaac Sim 物理文档](https://docs.isaacsim.omniverse.nvidia.com/latest/physics/simulation_fundamentals.html) |
| **MuJoCo** | 内置桌面、积木与机械臂使用原生 MJCF。希望切到 MuJoCo 时，请另存一个只用兼容资产的场景。将任意第三方 USD 转到该执行器，仍需逐项验证关节、碰撞、惯量和材质。[MuJoCo 建模文档](https://mujoco.readthedocs.io/en/stable/modeling.html) |
| **Isaac Lab** | 直接复用录制的 Isaac 场景，通过 Isaac Lab 张量接口读取所选机械臂的实际状态。扩展成并行强化学习任务时，可为各环境定义重置、观测、动作、奖励和终止条件。[Isaac Lab InteractiveScene 文档](https://isaac-sim.github.io/IsaacLab/main/source/how-to/create_scene.html) |

## 在 Isaac Lab 中复用场景

登录研究主机，用一次已经完成的 Isaac 机械臂示范运行 ID 执行以下命令。程序预约研究用 GPU，在原安装环境打开已归档的原生场景，保留 `/physicsScene`、物体位姿、机器人网格和厂商资源。

```bash
/opt/dozo/current/bin/dozo-isaaclab-scene "$SCENE_RUN_ID"
```

回放通过镜像自带的 `isaacsim.exp.base.python.kit` 启动 Isaac Lab 的 `SimulationContext` 和 `Articulation`。保存的 USD 已包含关节。实测偏差见回放报告。

命令打印新的结果文件 `/opt/dozo/current/var/dozo/scenes/isaaclab/<run-id>.<random-suffix>/result.json`，旁边的 `isaac.log` 是仿真日志。程序以 `spawn=None` 绑定已有机械臂，使用原生关节驱动回放第一个示范回合，从 Isaac Lab 的物理张量读取实际关节角，并检查固定底座与作者设定位置误差是否在 1 毫米内，测量底座转动关节的响应。这个单环境样例使用 Isaac Lab SimulationContext 和 CPU PhysX。[适配器实现](../simulation/isaac/isaaclab_reuse.py)


## OpenVLA 实际读到什么

每个示范回合保存原生 RGB `uint8 [T,H,W,3]` 和动作 `float32 [T,7]`。第 t 行把控制前拍摄的图像配给随后这个间隔内实际测得的动作。前 3 列是世界坐标系下工具中心点的 XYZ 平移，单位米。后 3 个旋转分量是 `R_after @ R_before.T` 的旋转向量，单位弧度。最后一列是夹爪状态，采集约定 −1 表示张开，读取时映射到 OpenVLA 的 +1。本示范在整个摆动过程中保持夹爪张开。

按完整回合分开训练和验证，用训练回合的动作估计归一化尺度。在各自回合内均匀选帧，保留图像、语言指令、动作、帧下标、划分和哈希。要观察训练是否更新，可看损失和梯度。要评价预测用独立回合的动作误差。要证明学会了任务，还需要在闭环中运行微调后的策略，并设定可测的任务成功条件。[场景数据读取实现](../dozo/robot_learning/policies/vla/openvla/openvla_scene.py) · [OpenVLA 参数与张量手册](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.zh-CN.md) · [OpenVLA 项目](https://openvla.github.io/)

### 自己核对录像、检查点与指标

从源码根目录，使用已安装 NumPy、Pillow 并能访问研究主机的 Python 环境。按场景录制、训练运行、评测的顺序输入三个 ID，以下命令把完整 JSON 核验记录保存到当前目录。

先在受信任且已经安装实验室根证书的电脑上，保存该 HTTPS 地址的私有登录状态。核验程序仅使用与这个主机匹配的工作台会话。下例的 CA 文件来自[HTTPS 手册](gateway-https.zh-CN.md)。在 Chromium 中登录、选取能读取这些实验的工作区，然后关闭浏览器。

```bash
umask 077
mkdir -p "$HOME/.dozo"
( cd workbench && npx playwright-core open --channel chrome --save-storage "$HOME/.dozo/session.json" "$DOZO_URL/workbench/" )
```

```bash
python3 scripts/verify_scene_training.py \
  --session-state "$HOME/.dozo/session.json" --ca-file DOZO-Lab-Root-CA.crt \
  "$DOZO_URL" \
  "$SCENE_RUN_ID" \
  "$TRAINING_RUN_ID" \
  "$BENCHMARK_RUN_ID" \
  > scene-training-receipt.json
```


## 部署位置和复现命令


先在开发机或已有 Node 的主机上，从 DOZO 源码根目录生成网页。将完整源码与构建好的 `workbench/dist` 放到研究主机后，运行该机的安装命令。已有检查环境能成功导入两个包时可原地复用。更新研究服务可安排在两次实验提交之间。

```bash
# Development machine, DOZO repository root
git submodule update --init --recursive
npm --prefix workbench ci
npm --prefix workbench run build

# Research host, repository root
lab_root=/opt/dozo/current
if [ ! -x "$lab_root/tools/scene-usd/bin/python" ]; then
  uv venv --python /usr/bin/python3 "$lab_root/tools/scene-usd"
fi
uv pip install --python "$lab_root/tools/scene-usd/bin/python" -r dozo/scenes/requirements.lock.txt
"$lab_root/tools/scene-usd/bin/python" -c 'from pxr import Usd; import numpy, PIL; print(Usd.GetVersion(), numpy.__version__, PIL.__version__)'
curl -fsSI "$DOZO_URL/workbench/"
```

研究主机的程序与界面按[发布流程](project-operations.zh-CN.md)一起更新。

| 相对研究主机部署根目录的位置 | 内容 |
| --- | --- |
| `configs/{simulation,research,vla,evaluation}/` | 安装后的场景、运行、训练和评测配置。修改源码仓库后同步有利于复现。 |
| `cache/scene-studio/kit/` | 下载资产所用的 Isaac 着色器缓存。渲染器离线运行，输入只读，每次使用独立的 Kit 用户目录，将输出写入本次运行目录。首次空缓存渲染可能较慢。 |
| `var/dozo/scenes/assets/<cache-key>/` | 完整的 `package/`、文件及哈希清单 `manifest.json`、实测 `geometry.json` 和用于仅几何降级的 `preview.obj`。 |
| `var/dozo/scenes/discovery/{blobs,meshes}/` | 研究主机上已校验的源文件及可复用的材质 GLB。场景文件保存固定版本的引用，原生仿真读取已安装的完整包。 |
| `var/dozo/scenes/registered.json`、同目录 `definitions/` | 资产注册记录和固定场景版本，含物体摆放及资产原始来源。 |
| `var/dozo/scenes/runs/scene-run-.../` | 固定的 `plan.json`、进度、最新 JPEG、MP4、轨迹、原生场景和报告。录示范时另存每回合数据。 |
| `var/dozo/vla/runs/vla-.../` | 训练运行或评测、配置、样本清单、指标、检查点与评测结果。 |

## 配置参考

以下四份文件均使用 `schema_version: 1`。表中列的是源码默认值，每次运行归档实际使用的设置。场景微调配置覆盖共享 OpenVLA 配方中的指定字段；基础权重、LoRA 目标层、学习率、分位数与优化器沿用主配方。[基础微调配置](../configs/robot_learning/policies/vla/openvla/finetune.json) · [配方与评测注册表](../configs/research/vla-monitor.json)

### 编辑器和资产库

[simulation/scene-studio.json](../configs/simulation/scene-studio.json)

在已安装的配置旁创建 `configs/simulation/scene-studio.local.json`，升级时即可保留站点预览限制。例如 `{"limits":{"max_preview_usd_bytes":67108864,"max_preview_triangles":1000000}}` 保留之前的 64 MiB 与一百万个三角形限制。两项都接受正整数，省略的项沿用发布版本的默认值。修改后再次读取时目录版本会更新，历史记录保持原样。如果直接修改了安装目录中的发布配置，部署会在覆盖前停止。请将预览设置移入本地文件，核对其他修改并恢复原安装版本的配置后重试。

| 配置项 | 默认值或示例 | 用途 |
| --- | --- | --- |
| `limits.max_objects` | `64` | 单个场景可保存的物体数上限。可保存空场景或示例的四个物体。 |
| `limits.max_name_length` | `96` | 场景名和注册资产名最多可用的字符数。 |
| `limits.max_position_m` | `5` | 坐标绝对值上限，单位米。锚点的 Z 坐标须大于等于零。 |
| `limits.min_scale` | `0.01` | 每个道具轴向缩放的最小正数。 |
| `limits.max_scale` | `10` | 每个道具轴向缩放上限。例如 0.15 表示原长的 15%。 |
| `limits.max_rotation_deg` | `360` | 单轴欧拉角绝对值上限。零姿态下偏航 90 度表示绕世界 Z 轴旋转 90 度。 |
| `limits.max_package_bytes` | `536870912` | 一个所选包内允许下载的原始字节总数，默认 512 MiB。 |
| `limits.max_package_files` | `2048` | 单个包的文件总数限制，纹理和元数据也计入。 |
| `limits.max_preview_vertices` | `1000000` | 展开 USD 实例后，预览可见网格的总顶点数上限。 |
| `limits.max_preview_usd_bytes` | `100663296` | 单个交互预览所需 USD 图层总字节数上限，默认 96 MiB。例如，合计 75 MiB 的图层可生成预览。安装和纹理上限、已有站点的自定义值与已安装的资产保持不变。 |
| `limits.max_preview_triangles` | `1500000` | 展开实例并将多边形转换为三角形后的数量上限。例如，74 万个四边形拆为 148 万个三角形，符合默认限额。超过限额时仍可查看发布方提供的缩略图。 |
| `limits.max_preview_cache_bytes` | `268435456` | 生成的 GLB 网格可占用的总磁盘空间，默认 256 MiB。写入新网格将超额时，优先移除最久没有访问的网格。 |
| `limits.max_preview_texture_bytes` | `268435456` | 一个模型用于预览的原始纹理总字节上限，在缩放前计算。CT 的实际纹理约 240 MiB，低于默认上限 256 MiB。更改此预算后使用新的预览缓存版本。 |
| `limits.max_preview_texture_edge` | `1024` | 网页纹理最长边的像素上限，例：4096 × 2048 缩至 1024 × 512。修改后使用新的材质缓存版本。 |
| `limits.max_preview_source_cache_bytes` | `402653184` | 预览使用的已校验源文件另有 384 MiB 磁盘缓存，生成预览及完整安装时都可以复用。 |
| `limits.preview_browser_cache_bytes` | `67108864` | 单个标签页内预览和编辑器共享的 GLB 文件缓存上限，默认 64 MiB。CT 约 23 MiB，可完整保留；空间不足时先移除最久未用的项目，重新打开模型时，网关按当前权限校验 ETag，返回 304 后复用本地正文。切换账户、权限或工作区会清空内存缓存。 |
| `limits.preview_selection_delay_ms` | `200` | 点选资产后等待的毫秒数。在此期间切换到另一项，上一项的网格请求就会取消。 |
| `limits.max_thumbnail_bytes` | `2097152` | 单个发布者预览图的上限，单位字节，默认 2 MiB。模型包单独计算。 |
| `limits.thumbnail_tile_edge` | `128` | 资源列表缩略图最长边的像素数。512 × 256 的发布者图片会生成 128 × 64 的列表缩略图。选中资源后仍可查看完整预览。 |
| `limits.thumbnail_poster_edge` | `512` | 右侧预览图最长边的像素数，保持宽高比。例如，1600 × 900 的原图可显示为 512 × 288。 |
| `limits.thumbnail_poster_max_bytes` | `98304` | 每张预览图的编码体积上限，默认 96 KiB；细节复杂的图像会继续等比缩小以满足上限。 |
| `limits.thumbnail_poster_quality` | `82` | WebP 编码质量，取值 1–100。主机缺少 WebP 编码器时生成同样受大小限制的 PNG。点击 **Publisher image** 可查看原图。 |
| `limits.source_page_size` | `32` | 一次搜索每页返回的匹配包名数量。 |
| `limits.max_source_packages` | `20000` | 建立来源目录索引时的包数上限，覆盖本次固定版的 2,919 个 NVIDIA 包。 |
| `limits.download_workers` | `4` | 下载一个选中包时的并发文件传输数。 |
| `limits.network_timeout_s` | `40` | 单次外部网络连接或读取的超时秒数，完整包可耗时更长。 |
| `limits.inspection_timeout_s` | `120` | 下载完成后，独立 USD 检查进程的最长运行秒数。 |
| `limits.request_bytes` | `131072` | 场景写入请求允许的最大 JSON 大小，单位字节。 |
| `uninstalled_bounds_m` | `[0.1,0.1,0.1]` | 发现新资产后、读取原生几何前使用的 XYZ 占位尺寸，单位米。 |
| `inspector_python` | `tools/scene-usd/bin/python` | 相对于研究部署根目录的检查器 Python 路径。 |

每个 `assets[]` 项包含稳定的 `id`、显示 `label`、类型 `kind`（robot、box、table 或 usd）、原生 `size_m`、预览 `color`、兼容引擎 `engines` 和可选初始缩放 `default_scale`。例如纸箱初始缩放为 `[0.15,0.15,0.15]`。外部模型还带有 `source.id`、`label`、HF `repository`、完整 Git `revision`、包目录 `package`、相对包目录的 USD `entrypoint`、可选的相对缩略图 `thumbnail` 及发布者 `license`。纸箱配置可作为完整注册样例。网页添加的资产保存在数据目录。机械臂的初始姿态来自共享抓取配置的五个 `scene.home_arm_rad` 和夹爪 `motion.open_jaw_rad`。[初始姿态配置](../configs/simulation/grasp.json)

### 仿真和录制

[simulation/scene-runtime.json](../configs/simulation/scene-runtime.json)

| 配置项 | 默认值或示例 | 用途 |
| --- | --- | --- |
| `image_size_px` | `[512,384]` | 原生 RGB 宽、高。保存的数组维度顺序是高在宽之前。 |
| `fps` | `12` | 每个仿真秒内录制的视频帧和动作间隔数。 |
| `physics_hz` | `120` | 物理积分频率。120 Hz 配 12 fps，每个动作间隔内有 10 个仿真步。 |
| `preview_frames` | `24` | 物理预览的帧数。在 12 fps 时，24 帧覆盖两个仿真秒。 |
| `demo_frames` | `16` | 每个示范回合的图像帧数与对应动作数。 |
| `episodes` | `episode_000/train/31, episode_001/train/52, episode_002/validation/77` | 每项包含唯一 id、整回合的 train/validation 划分和 seed。种子控制底座初始角度及摆动幅度。 |
| `settle_steps` | `90` | 每次复位后让场景稳定的物理步数。 |
| `warmup_renders` | `8` | Isaac 开始录像前的渲染预热次数。 |
| `task_id` | `roarm.sweep-left-return.v1` | 版本化任务同时指定示范动作、模型指令、世界坐标动作格式和左移回位的评分规则。系统在录制前拒绝未知任务或与任务不符的指令。 |
| `base_sweep_rad` | `[0.4,0.65]` | 底座向外摆动的幅度范围，单位弧度，由回合种子采样。 |
| `base_start_offset_rad` | `[-0.16,0.16]` | 复位时相对初始底座角度的随机偏移范围，单位弧度。 |
| `min_observed_travel_m` | `0.015` | 录制回合所需的最小实测末端累计路径长度，单位米。 |
| `camera_direction` | `[0.44,1.12,1.14]` | 从场景中心指向相机的世界方向，计算前会归一化。 |
| `camera_fovy_deg` | `43` | 垂直视场角，单位度，增大会扩宽视野。 |
| `min_view_radius_m` | `0.38` | 对空场景或小场景构图时的最小取景半径，单位米。 |
| `preview_safety_timeout_s` | `420` | 两种原生运行模式的实际耗时上限，单位秒。 |
| `dynamic_box_density_kg_m3` | `600` | 内置动态积木的密度，单位千克/立方米，质量随体积改变。 |
| `jpeg_quality` | `84` | 网页当前仿真 JPEG 帧的压缩质量。 |
| `dome_intensity` | `440` | Isaac 环境穹顶光强度。 |
| `distant_intensity` | `900` | Isaac 方向光强度。 |
| `ground_span_m` | `24` | Isaac 地面的尺寸参数，单位米。 |
| `ground_color_linear` | `[0.06,0.073,0.081]` | 地面的线性 RGB 颜色分量。 |

### OpenVLA 场景微调

[scene-finetune.json](../configs/robot_learning/policies/vla/openvla/scene-finetune.json)

| 配置项 | 默认值或示例 | 用途 |
| --- | --- | --- |
| `input` | `scene_demonstrations` | 指定场景示范读取器，实际输入文件由所选场景录制的运行 ID 决定。 |
| `tasks` | `["scene_motion"]` | 此配方覆盖的任务 ID，当前采集器生成 scene_motion。 |
| `train_frames_per_episode` | `6` | 每个训练回合最多均匀采样的图像动作对数量，示例两个训练回合共 12 帧。 |
| `validation_frames_per_episode` | `3` | 每个独立验证回合最多均匀选择的图像动作对数量。 |
| `steps` | `4` | 快速微调的优化器更新次数。 |
| `accumulation_steps` | `1` | 积累多少个微批次的梯度后执行一次优化器更新。 |

### 保留回合动作评测

[evaluation/scene-heldout-actions.json](../configs/evaluation/scene-heldout-actions.json)

| 配置项 | 默认值或示例 | 用途 |
| --- | --- | --- |
| `suite` | `scene-heldout-actions` | 每次评测记录中使用的稳定套件 ID。 |
| `label` | `Scene editor · held-out motion` | 训练页面显示的套件名称。 |
| `kind` | `offline` | 在归档相机观测和指令上做离线预测。 |
| `input` | `scene_demonstrations` | 使用与训练运行一致的场景示范数据格式。 |
| `description` | `Compare the original and adapted OpenVLA…` | 展示给操作者的评测说明。 |
| `split` | `validation` | 要计分的回合划分。 |
| `tasks` | `[{"id":"scene_motion","label":"Recorded arm motion"}]` | 每项通过 id 确定评测任务，通过 label 提供显示名称。 |


## 遇到问题如何定位

| 现象 | 核对和处理 |
| --- | --- |
| 发现多个主 USD | 查看发布方元数据，在 **Package details** 填写相对包目录的主 USD 路径。示例纸箱的入口是 `simready_usd/sm_box_corrugated_white_a10_01.usd`。 |
| 导入中断 | 查看是字节数或文件数超过限制、检查器缺失、摘要不匹配、依赖未解析，还是网格不兼容。核对提交号、包许可、完整目录和检查器版本。未完成的临时目录会被清理；网络恢复后可重试。 |
| 保存被拒绝 | 刷新最新配置。请使用平台管理员账号，或选择你拥有编辑权限的工作空间。核对物体已安装、对象 ID 唯一、Z 非负，机械臂缩放为 1。 |
| 无法启动仿真 | 先保存改动，选择场景全部物体兼容的引擎，等待占用 GPU 的作业结束。录示范需选定机械臂实例，物理预览可以只用空地面。Simulation Computer 没有可用的 CUDA GPU 时，**Run simulation** 上方的提示会说明为何暂不能运行。 |
| 原生运行或训练失败 | 打开运行日志、轨迹和固定计划，核对原生帧尺寸、资源哈希、运动行程及各回合划分。保留失败记录。只需调整训练时可以复用已完成的采集，用于第二次训练运行；需要更换采集时重新做一次场景录制。 |

从源码根目录激活已安装 NumPy 的 Python 环境，再运行 `python3 -m unittest discover -s tests -p 'test_scene*.py'`，可检查场景存储、运行和训练的数据契约。`python3 -m unittest discover -s web/tests -p test_scene_api.py` 检查操作者权限和过期配置处理。构建前端后，`npm --prefix workbench run test:simulation` 在临时环境中跑浏览器工作流。前文的在线实测记录可进一步核对真实 GPU、仿真渲染及模型产物。

## 在场景页面训练和测试检查点

1. 打开已保存的布局，或从空场景拖入 RoArm 和物体，点击 **Save scene**。选择所有资产均支持的引擎。本实验中的 NVIDIA USD 纸箱支持 Isaac。
2. 在 **Scene simulation** 选择 **Run → Demonstrations**、目标机械臂和 **Run simulation**。录制完成后，在场景训练区选择该次示范，核对训练与验证的回合数及帧数，然后点 **Fine-tune OpenVLA**。面板会显示优化步数，**Open training run** 可查看训练记录。若要使用修改后的布局训练，请保存新版本并重新录制。
3. 点 **Test this checkpoint**，或手动选择 **Run → Policy test**、**Policy robot** 和 **Policy checkpoint**。卡片显示适配器大小、验证误差、数据来源和检查点摘要。展开 **Unavailable checkpoints** 可查看各模型不可用的原因。来自另一场景的模型也可用于测试，前提是动作格式兼容。
4. 点击 **Run policy test**。每次推理前仿真器都会渲染相机画面，页面显示最新可用帧和当前决策步。首次加载模型通常较慢；浏览器刷新期间仿真可能已执行多步。运行结束后，原链接可直接播放 H.264 录像，查看动作轨迹、数组和任务判定。
5. 从 **Training → Run benchmark → Scene editor · held-out motion** 可另行启动留出集评测。基础模型和微调模型读取同一组观测。在场景闭环测试中则应查看实际末端运动和任务是否达标。

设模型做出 T 次决策。归档包含 uint8 RGB 图像 `rgb[T,H,W,3]`、末帧 `final_rgb[H,W,3]`、预测和实测的七维动作 `[T,7]`，以及每步六个关节目标。前六个动作分量分别是世界坐标系的平移增量（米）和旋转向量增量（弧度），最后一个分量控制开合。五个机械臂关节通过阻尼逆运动学逼近目标，另一个关节控制夹爪。两个引擎共用这份动作定义。

本次示范为末端向左扫动并回到起点。评分同时检查向左位移和回位误差。更换任务指令时需要对应的评分规则。场景里有纸箱和黄方块，本次训练数据记录的是扫动动作。[项目发布手册](project-operations.zh-CN.md)

### 核对归档与断点续传

预览、示范和模型测试完成时，会在运行详情的 `artifact_sha256` 中保存原生场景、回放、轨迹、计划、相机末帧、报告以及已输出的检查图或策略数组的摘要。各示范回合的 NPZ 摘要位于示范清单内。旧记录保留当时保存的摘要；旧版计划仍能按原始 JSON 内容摘要校验。进程日志允许在关闭时继续追加。

Simulation Computer 的回合下载支持 HEAD 请求和字节范围。例如，可以从 **Recorded episodes** 复制文件地址，用 `curl -I "$URL"` 查看字节数，用 `curl -f -C - -o episode.npz "$URL"` 继续下载本地未完成的文件，再将 `shasum -a 256 episode.npz` 与示范清单比较。已固定的文件若缺失或被修改，服务返回 HTTP 409。用户接收的内容来自服务端核对过的同一份字节快照。

每个示范回合都通过原生工具中心点位姿和夹爪反馈校验。左移量和回位误差达到配置要求后才会发布训练清单。新清单保存任务 ID 和两项测量值。旧版清单中原有的标准左移回位指令按相同任务解释。其他旧标签可继续查阅，提交新训练或策略测试时会提示缺少验证。可以在仓库内运行 `python -m dozo.scenes.demo_artifacts /path/to/scene-run`，单独用原生轨迹复算各回合。


### 黄色方块抓取任务

在桌面或地面放置单位缩放的 RoArm，以及一个在机械臂可达范围内的黄色方块。在执行控制中选择 **Grasp and hold the yellow cube**。如果场景中有多个方块，请明确选定目标实例。仿真专家读取稳定后的方块位置，执行接近、下降、闭合夹爪、抬升、持稳。学习策略只接收动作前的 RGB 图像和任务指令。动作由世界坐标中的末端位姿增量（米、弧度）与二值夹爪组成。

最后 1 秒按每个物理步采样。方块中心相对稳定起始位置的最低抬升须达到 50 毫米，双指垫同时接触的步数占比须达到 95%，且不得接触地面或桌面。窗口未完整时记为无法判定。开爪对照沿相同专家轨迹执行并保持夹爪张开，生成回放和评分，不产生训练样本。仿真接触测量只属于这个仿真目标实例。

选 **Run → Open-jaw** 后点 **Run open-jaw control** 启动对照。在 **Recorded runs** 中选中抓取策略测试或对照，可在 **Grasp score** 卡片看到判定结果，以及最低持稳高度、双指接触占比和桌面接触步数，旁边列出该运行计划中保存的阈值。运行完成后，卡片按运行轨迹重建最后持稳窗口内每个物理步的高度与双指接触条带；只有重建结果与记录的最低高度一致时才显示该条带。**Open-jaw control** 卡片把场景内最新一次对照与最新一次抓取示范并排比较。**Recorded runs** 逐行列出运行类型、布局、判定、最低高度和接触占比。

`configs/simulation/scene-runtime.json` 的 `grasp_policy_timeout_s` 是抓取策略闭环评测的实际时间上限，单位秒，取正数且至少等于单次响应的时限。默认 3600。例如改为 1800 可将试验限时缩短到 30 分钟，仿真持稳时长不变。物理和渲染频率、动作阶段秒数、夹爪弧度与抓取阈值来自已有的 `configs/simulation/grasp.json`，运行计划保存对应数值。

选择已冻结的 OpenVLA 权重和已落地的迁移场景后，可以在启动原生策略运行前勾选 **Reserve one sealed trial for this checkpoint and world**。DOZO 会比较该布局与模型的全部训练、验证来源，提前保存运行 ID、计划、权重和布局摘要。中断或失败保留原记录与名额。同一布局允许其他冻结权重各自测试一次，便于配对比较。常规运行单列为开发评测。工作区编辑者仍可查看场景，因此记录证明试验预先登记，不代表研究员双盲。

从采集建场景、对比多个布局并为已调试的现场控制站准备检查点，请参阅[世界迁移操作指南](world-transfer.zh-CN.md)。
