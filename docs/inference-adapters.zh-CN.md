# 登记并测试推理适配器

工作区登记的适配器可以运行离线数值推理，也可以按输入输出约定接入 MuJoCo 场景。编辑者分别登记控制器和评分器，在 Scene editor 中为每项任务选择两个版本。每个版本记录输入输出定义、运行时版本、创建人、创建时间和清单 SHA-256。[可运行的清单](../configs/integrations/cartesian-gain.json)

## 登记第一个版本

1. 登录后选择应拥有该版本的工作区，打开 **Integrations → Registered adapters → Register adapter**。
2. 使用 Cartesian gain 示例。该算法读入米制笛卡尔位置误差，输出同一坐标系下建议的位移量。保存清单后打开已登记的版本。
3. 输入下面的一条样本并运行离线推理。预期两项输出约为 0.02 和 −0.01 米。返回的 JSON 会保留 float32 运算结果的十进制表示。

```json
{"inputs":{"state":[0.04,-0.02]}}
```

从 Hugging Face 接入时，可把推理清单放入模型仓库，将该 JSON 文件导入同一工作区。下载完成后打开导入详情，选择清单文件并登记。系统核验文件哈希，保存来源仓库、精确提交以及文件 SHA-256，并独立保存已验证的清单。以后删除本地下载副本也可以用已登记版本复现这次数值推理。普通的 Hugging Face 模型配置或分词器配置需要相应的模型运行时才能执行预测。

### Transformer 和 OpenVLA 权重

Hugging Face 导入可以按精确提交保存受支持格式的模型分片及配置文件。内置向量适配器接受数值向量和 JSON 表达的全连接权重。单个 safetensors 分片、图像、文本指令或任意 Transformer 权重不能直接作为该接口的输入。现有 OpenVLA 方向使用固定的模型实现、图像处理器、权重与归一化统计，其专用路径会处理 RGB 图像和指令并解码动作 token。接入其他 VLA 时，应把审查过的加载器装入适合的计算工作进程，明确图像约定、词元编码、动作缩放，用留出样本与原实现核对预测，再接入选定的训练配方或场景运行器。[OpenVLA 推理实现](../dozo/robot_learning/policies/vla/openvla/openvla_inference.py) · [OpenVLA 训练与评测](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.zh-CN.md)

### 清单字段

| 字段 | 含义和示例 |
| --- | --- |
| `schema_version` | 协议版本，当前填整数 `1`。 |
| `id`、`version` | ID 使用小写并以字母开头，版本使用三段数字；示例为 `cartesian-gain` 和 `1.0.0`。修改内容或来源时应登记新版本。 |
| `name`、`kind`、`adapter` | 分别指定显示名称、分类和运行时。分类可选 `model` 或 `algorithm`，用于浏览筛选。运行时如 `dense_numpy_v1`，负责实际计算。 |
| `inputs`、`outputs` | 各声明一个具名向量，例如 `state` 和 `action`。采用固定形状如 `[2]`，元素类型为 `float32`。一次请求处理一条样本。 |
| `features` | 按下标顺序列出各分量的不同名称，例如 `["error_x","error_y"]`。 |
| `units`、`frame` | 每个分量各写一个单位，例如 `["m","m"]`。整组向量指定一个坐标系，例如 `robot_base`。无量纲量可使用字符串 `"1"`。调用方需预先将样本换算到该单位和坐标系。 |
| `parameters` | 此运行时专用的 JSON 参数。内置全连接运行时按顺序执行 `layers` 数组，每层声明 `weights[O,I]`、`bias[O]` 和 `activation`。例如对角元素为 0.5 的 2 × 2 对角矩阵可将两个输入分别减半。 |

每层先算 `W @ x + b`，再应用 `identity`、`relu` 或 `tanh`。最后一层宽度必须等于声明的输出宽度。系统检查错误形状、布尔值、用字符串表示的数值、缺失或多余的输入名、非有限数和输出类型。推理结果仅为数值建议，执行这一请求不会向机械臂发送指令。

## 导入自己训练的 PyTorch 模型

在 DOZO 检出仓库内，从训练进程将已拟合的内存模型交给[导出函数](../examples/adapters/export_torch_dense.py)。支持 float32 的单层 Linear，或由 Linear 构成的平铺 Sequential 多层感知器，每层后可选 ReLU 或 Tanh。无偏置层会导出全零偏置。导出的清单包含训练得到的权重，Simulation Computer 端使用 NumPy 推理，PyTorch 只在导出端使用。导出器会拒绝带前向 hook 或含不支持变换的模型。

下例假设模型输入和输出各有两个分量。导出前请按训练约定修改模板中的形状、特征顺序、单位和坐标系。对于需要归一化的输入，请先执行训练时相同的预处理，或将相应变换合并到全连接参数中。

```python
import json
from pathlib import Path

from examples.adapters.export_torch_dense import export_dense

contract = json.loads(Path("configs/integrations/cartesian-gain.json").read_text())
contract.update(id="learned-offset", name="Learned offset", version="1.0.0")
manifest = export_dense(trained_model.eval(), contract)
Path("adapter.json").write_text(json.dumps(manifest, separators=(",", ":"), allow_nan=False))
```

可以在工作区登记生成的 JSON，也可以把文件放入 Hugging Face 模型仓库再导入。[参考测试](../tests/test_torch_dense_export.py)用 SGD 拟合一个 2 → 4 → 2 的神经网络，按输出维、输入维的次序导出权重，再在 32 条留出向量上对比 DOZO 与原生 PyTorch 输出，绝对和相对容差均为 1e−6。每次接入新模型时应使用各自的代表性数据复核。

## 编写新的算法

仓库附有可审查和独立安装的[死区控制器示例包](../examples/adapters/band-controller)。其中每个分量按死区、比例增益和最大步长计算。使用[示例清单](../examples/adapters/band-controller/manifest.json)时，0.004 米和 −0.3 米的输入误差得到 0 米和约 −0.01 米的输出。

1. 实现 `label`、`validate(parameters, input_width, output_width, limits)` 和 `predict(parameters, state)`。校验函数应拒绝未知或格式有误的参数、数量过大的参数和不兼容的输入输出宽度。预测函数读入形状为 `[I]` 的有限 NumPy float32 向量，返回形状为 `[O]` 的有限 NumPy float32 向量。插件直接在研究服务进程中运行，计算量应有明确上限，并避免文件、网络或设备副作用。[参考实现](../examples/adapters/band-controller/dozo_band_controller.py)
2. 在 Python 包的 `dozo.inference.v1` 入口组声明运行时 ID。完成代码和依赖审查后，在检出仓库的构建机上生成 wheel。下面的命令假设构建环境已经装好 setuptools、wheel 和 NumPy。[包声明](../examples/adapters/band-controller/pyproject.toml)

```bash
python -m pip wheel --no-deps --no-build-isolation \
  --wheel-dir /tmp/dozo-reviewed-wheels ./examples/adapters/band-controller
```

3. 将 wheel 复制到研究主机后，装入工作台实际使用的解释器。在受版本控制的配置中，在 `enabled_plugins` 中追加下方条目，再按项目部署流程更新研究主机的 simulation 角色并重启 `dozo-sim-viewer.service`。在接入列表中确认该运行时可用。[适配器配置](../configs/project/adapter-registry.json) · [部署流程](project-operations.zh-CN.md)

```bash
/opt/dozo/current/runtime/.venv/bin/python -m pip install --no-deps \
  /tmp/dozo-reviewed-wheels/dozo_band_controller-1.0.0-py3-none-any.whl
```

```json
{"id":"band_controller","distribution":"dozo-band-controller","version":"1.0.0"}
```

4. 在工作区登记示例清单，分别测试死区内外的输入并查看返回的运行时版本。已发布的包版本应保持不可变，变更行为时同时升级包版本。历史清单始终可读取，重新预测则需要原来登记的运行时版本。

### 配置限额与权限

| 配置项 | 默认值 | 作用范围 |
| --- | ---: | --- |
| `max_manifest_bytes` | 1,048,576 | 以字节计，限制单个请求、导入清单文件和规范化后存储的清单。 |
| `max_workspace_bytes` | 33,554,432 | 每工作区所有清单字节数之和，包含已归档版本。 |
| `max_versions_per_workspace` | 256 | 每工作区最多保存的清单版本总数。 |
| `max_vector_width` | 256 | 输入、输出或全连接隐藏层的最大分量数。 |
| `max_dense_layers` | 8 | 内置全连接运行时的最大层数。 |
| `max_dense_parameters` | 65,536 | 一份清单所有权重和偏置元素的总数上限。 |
| `enabled_plugins` | `dozo-radial-step==1.0.0` | 站点管理员批准的扩展包列表，每项固定运行时 ID、包名及精确版本号。 |

工作区 Viewer 可以查看版本及清单。Editor 和平台管理员可以登记、预测、归档和恢复。永久删除要求平台管理员先归档，并用该版本的完整 SHA-256 确认。管理其他工作区的数据时先切换到所属工作区。停用工作区前清除其适配器版本及 Hugging Face 导入。持久化登记表位于研究主机部署根目录的 `var/dozo/integrations/adapters.sqlite3`。

### HTTP 接口

根路径为 `/api/integrations/adapters`。写操作携带会话 Cookie、工作台同源的 Origin、`Content-Type: application/json` 以及 `X-Workcell-Action: adapter`。可将 `X-Dozo-Workspace` 设为当前选中的工作区，以便拒绝过期页面发出的请求。

| 方法与后缀 | 请求或返回 |
| --- | --- |
| GET 根路径 | 返回工作区版本列表、运行时及其可用状态、编辑权限和示例清单。 |
| POST 根路径 | 发送完整清单或 `{"import_id":"hub-…","path":"adapter.json"}`。首次成功返回 201，内容与来源相同的重复提交返回 200。 |
| GET `/{id}/{version}` | 返回登记信息及原清单。 |
| POST `/{id}/{version}/predict` | 发送 `{"inputs":{"state":[0.04,-0.02]}}`。结果含具名输出、清单摘要、运行时版本和推理毫秒数。 |
| POST `/{id}/{version}/archive` 或 `/restore` | 发送 `{}`。归档保留版本信息和参数，恢复后即可重新运行。 |
| POST `/{id}/{version}/delete` | 管理员针对已归档版本提交 `{"digest":"<full manifest SHA-256>"}` 确认永久删除。 |

## 在工作区组合 MuJoCo 任务

1. 在 **Integrations → Registered adapters → Register adapter** 分别登记 **Affine base-joint servo** 和 **TCP height score**。两者都使用内置的 NumPy 运行时。修改清单里的 ID、名称和参数即可登记自己的版本。新工作区的已登记列表为空。[控制器清单](../configs/integrations/servo-affine.json) · [评分器清单](../configs/integrations/tcp-height-score.json)
2. 打开 **Scene editor**，放置一台 RoArm-M3 并保存场景。在 **Scene simulation** 选 **MuJoCo → Adapters**，分别选择受控机器人、控制器和终态评分器。使用物体位置输入时，再选一个已放置的动态方块。
3. 设置 **Control intervals**（1–256）和 **Passing score**。点击 **Run simulation** 立即执行，或通过 **Save as a workspace task template** 固定本次组合。可从 **Simulation** 打开或运行保存的版本。运行详情显示终态得分，可下载物理报告、计划和轨迹。

`mujoco-vector-v1` 约定每个适配器读取一个具名的有限 float32 向量。首个控制输入来自原生仿真稳定后的状态，此后每个控制周期使用上个周期结束时的实测状态。终态评分器在最后一个周期结束后调用一次。每个周期执行 `physics_hz / fps` 个物理步。控制器和评分器可分别选用不同的观测。

| 张量 | 分量顺序 | 单位和坐标系 |
| --- | --- | --- |
| 输入 `joints`、输出 `targets` | `link1, link2, link3, link4, link5, gripper_link` | 六个关节角，弧度，`robot_joint`。控制器输出绝对关节目标。 |
| 输入 `tcp` 或 `object` | `x, y, z` | 三个分量，米，`world`。分别代表所选机器人的工具中心点或所选动态方块的中心。 |
| 输出 `score` | `score` | 无量纲标量，单位 `1`，坐标系标记 `task`。终态得分大于等于阈值即通过。 |

例如，仿射控制器在每个周期消除底座角度与 0.30 rad 之间一半的误差。高度评分器将工具中心点的世界系高度除以一米，阈值 0.25 即要求终态高度达到 0.25 m。逐周期轨迹保存控制器的观测、请求的目标、按原生关节限位裁剪后实际下发的目标，以及随后的实测状态。

### 接入独立 Python 控制器或评分器

在目标工作区打开 **Integrations → Registered adapters → Upload Python wheel**，选择通过 `dozo.inference.v1` 声明入口的主 wheel，可同时选择依赖 wheel。工作进程以固定的 NumPy 基础环境离线解析 Python 3.12 Linux wheel。[双入口示例](../examples/adapters/joint-task) 可用 `python -m pip wheel --no-deps ./examples/adapters/joint-task` 构建。上传时勾选 **Register included adapter manifests** 即可同时登记控制器和评分器。将 JSON 清单打包到名为 `dozo_adapters` 的目录下。任一清单无效或版本冲突时，整批上传回滚。

对于没有附带清单的 wheel，打开 **Register adapter**，在 **Runtime source** 选择已安装的 wheel，再提交引用该包入口的清单。安装列表显示发行包名、版本、入口和摘要。每个工作区独立保存 wheel 集合。编辑者移除引用它的适配器登记后即可移除该集合。在相同基础镜像上重复提交相同文件可安全重试。

研究主机需要可用的 Docker。首次上传时，DOZO 根据随发布提供的构建文件准备共享基础镜像。每次安装均固定镜像 ID、wheel 文件名和 SHA-256。迁移旧实验时需保留该镜像和安装数据库。上传的代码以非 root 用户在临时容器中运行，容器关闭网络、不挂载宿主文件。控制器和评分器各自在首次调用时启动，连续采样复用进程，运行结束或空闲超时即释放私有环境；下次调用从同一组固定文件加载。已有的站点级登记沿用原运行时。

站点配置默认每组 wheel 最多 16 MiB、32 个文件，每工作区最多 128 MiB、32 组安装，同时最多 8 个工作进程。每个工作进程限 512 MiB 内存，启动限时 60 秒，单次调用限时 10 秒，空闲 20 秒后回收。可按主机容量调整。登录后通过 `GET /api/integrations/adapters/wheels` 查询安装列表。向该接口 POST `files`（主包在前，每项含文件名 `name` 和 base64 字段 `data`）及布尔值 `register_manifests`，并使用适配器操作请求头，即可上传。手动登记向适配器根接口提交 `{manifest, wheel_digest}`。[工作区 wheel 配置](../configs/project/workspace-wheels.json)

工作区编辑者随后可登记任一示例清单或自己的兼容清单。使用 **Bounded base-joint servo** 和 **Terminal base-joint accuracy** 时，可设置 48 个周期、通过阈值 0.8。得分为 `1 − abs(measured_base_rad − goal_rad) / scale_rad`。[控制器清单](../configs/integrations/joint-servo.json) · [评分器清单](../configs/integrations/joint-accuracy.json)

登录后，`GET /api/integrations/adapters?view=scene` 返回当前工作区可选的版本。通过 `POST /api/scenes/runs` 启动时，传入 `mode: "adapter"`、`engine: "mujoco"`、已保存的 `scene_id`、场景中的 `robot_id` 以及 `adapter_pair`。组合包含 `controller` 和 `scorer`（各有 `id`、`version`、`digest`）、`steps`、`pass_at`；使用物体观测时还需 `object_id`。模板和运行计划保存精确清单与运行时版本。登记新版本后仍可重放原组合。已归档的版本须先恢复，重跑时须安装原运行时。已完成的实验记录继续在原工作区可读。

## 试跑自定义三维算法

打开 **Integrations → Registered adapters → Register adapter**，在 **Manifest template** 选择 **Radial Cartesian step**，点击 **Register version**。进入该版本，将以下内容填入输入框，点击 **Run inference**。

```json
{"inputs":{"state":[0.03,0.04,0]}}
```

该 Python 插件使用球形死区，沿误差方向输出位移。误差长度为 `r` 时，输出长度为 `min(max_step_m, gain * max(r - deadband_m, 0))`。默认死区 2 毫米，增益 0.5，总步长上限 10 毫米。示例输出约为 `[0.006,0.008,0]` 米；仅沿 X 偏差 8 毫米时输出 3 毫米，落入死区时输出零。输入输出都是机器人底座坐标系的 float32 三维 XYZ 向量。插件的可选 `validate_io(inputs, outputs)` 接口在注册和推理时校验名字、特征顺序、坐标系及单位。这里执行一次数值计算，供检查算法输出。

研究主机发布时将已审查的源代码放入 `deploy/plugins/radial-step`，把固定版本的包安装到工作台虚拟环境，并检查入口和源文件摘要。研究主机上的示例清单位于 `configs/integrations/radial-step.json`。在网页点击注册后，版本属于当前选定的工作区。[算法源码](../examples/adapters/radial-step/dozo_radial_step.py) · [可编辑的清单](../examples/adapters/radial-step/manifest.json)
