# 将模型、算法、数据集或硬件接入 DOZO

在 Simulation Computer 的工作台网页选好工作区，打开 **Platform → Integrations**。**Registered adapters** 管理可执行推理版本，**Hugging Face imports** 管理下载的文件，**Evaluation → Checkpoints** 保存训练生成的权重及指标。

## 试跑自己的模型或算法

1. 在 **Registered adapters** 点击 **Register adapter**。表单预填了一个二维位移控制器的完整示例。自己的实现使用新的小写 ID 和版本，控制算法将 `kind` 填为 `algorithm`，学习得到的映射可填为 `model`。
2. 为每个输入和输出声明名称、数据类型、形状、特征顺序、单位和坐标系。自带的稠密网络运行时接受一个 float32 状态向量，输出一个 float32 动作向量。每层权重形状为 `[output_width, input_width]`，偏置为 `[output_width]`。
3. 打开版本详情，在 **Inference input (JSON)** 填入下方样例并点 **Run inference**。示例在机器人底座坐标系下接收横向与纵向位置误差，单位为米。两轴增益都是 0.5，输出应接近 `[0.02, -0.01]` 米。响应同时显示推理耗时、运行时版本和清单摘要。这个操作只在 Simulation Computer 上计算一次，可用于核对数值。

   ```json
   {"inputs":{"state":[0.04,-0.02]}}
   ```

4. 权重或算法变更时增加版本。详情页支持归档和恢复。自定义 Python 算法可从可安装的示例包开始，固定依赖版本并通过发布流程启用。需要图像、token 或时序输入的 VLA 使用专门的运行时。仿真可选策略和训练配方各有自己的接口。[清单示例](../configs/integrations/cartesian-gain.json) · [运行时开发指南](inference-adapters.zh-CN.md)

## 从 Hugging Face 自动下载

1. 打开 **Hugging Face imports → Import from Hugging Face**，选 **Model** 或 **Dataset**，输入公开仓库 ID 或仓库地址。可填分支、标签或完整提交号。平台将分支和标签解析成不可变提交号，再按提交校验下载内容。[Hugging Face 版本说明](https://huggingface.co/docs/huggingface_hub/guides/download)
2. 第一次试模型可填 `hf-internal-testing/tiny-random-bert`，文件填 `model.safetensors`。试数据集可选 `cornell-movie-review-data/rotten_tomatoes`，文件填 `test.parquet`。在 **File paths** 中每行填一个仓库内的完整路径，留空会下载该版本所有受支持的文件。
3. 点击 **Start import**，传输由 Simulation Computer 负责，可关闭网页。重新打开仍可查看任务状态、字节数、提交号和错误原因。点开 **Import details** 可按路径查找文件、查看 SHA-256 并下载校验过的文件。同一工作区内，仓库、提交和所选文件一致的快照共享存储。
4. 如果模型仓库带有 DOZO 适配器清单，先导入该 JSON，再在已完成记录的 **DOZO adapter manifest in this import** 输入文件路径，点击 **Register from import**。版本会记录来源提交号、文件及摘要。普通 Transformers 配置有自己的接口。要推理，还需匹配模型运行时及预处理；要训练，还需把原始样本转换为对应配方所需的 episode。符合某个基础模型数据格式的数据集导入，可在 **Training → Foundation models → Register a dataset** 登记用于训练。[基础模型训练](foundation-training.zh-CN.md)
5. 在详情中可取消传输或删除已结束的导入。已有基础模型训练数据集从中登记的导入会被保留，不能删除。默认每次上限为 32 GiB、20,000 个文件，每个工作区的快照上限为 128 GiB，至少保留 4 GiB 磁盘空间。大仓库可指定分片。文件保存于研究主机的 `/opt/dozo/current/var/dozo/hub`，详情显示具体路径。导入支持可公开下载的文件，压缩包按原样保存，使用时遵守发布方许可证。[导入配置和文件类型](../configs/project/hub.json)

## 统一接入与验收

| 类型 | 需要声明 | 如何验收 |
| --- | --- | --- |
| 推理适配器 | 工作区、ID、版本、模型或算法类别、运行时版本。清单声明输入输出、特征顺序、数据类型、形状、单位、坐标系。 | 给一个已知输入、期望输出和容差；验证形状错误及非有限值会被拒绝。实验记录保留清单摘要和样例。 |
| 模型权重 | 来源仓库、固定提交号、文件路径和摘要。记录许可证、模型卡、预处理、分词器或归一化、算力需求。 | 检查权重形状，使用对应运行时加载，用固定样本跑一次推理，再做 benchmark。下载校验与推理各有可核对的结果。 |
| 训练数据 | 保留原始文件及来源，声明 episode 和时间步的对应关系、采集时间、数据模态、动作单位和坐标系、图像格式、划分及缺失处理。 | 按训练配方做转换，发布数据集版本。场景 OpenVLA 的 RGB 解码后是 `[H,W,3]`，每个时间步对应一条指令和一个七维动作。保留归一化、夹爪编码、训练与留出 episode，以及转换器版本。[数据流程](data-training.zh-CN.md) · [场景录制格式](scene-studio.zh-CN.md) |
| 物理设备 | 先在 **Hardware → Library** 添加厂商、型号及类别，再在 **Hardware → Devices → Register device** 给每一台设备分配稳定 ID，填写用途、接口、序列号或稳定端口，选择观测来源。 | 新协议需实现驱动，声明单位、坐标系、采集时间及过期阈值。验收启动、重连、反馈停止及缺少电压时的显示。USB 已枚举、控制板回包、供电已确认是三项独立证据。[监控指标说明](monitoring-metrics.zh-CN.md) |
| 仿真或真机策略 | 明确观测到模型输入、模型输出到动作的映射；声明相机标定、频率、动作范围及终止条件。 | 用目标仿真器验证并保存回放和测量结果。独立推理返回数据；要驱动设备还需接上相应控制接口，并单独完成现场验收。 |

工作区查看者可以查看记录、下载文件；编辑者与管理员可在当前工作区管理导入、注册版本并执行推理。硬件清单由平台管理员维护。设备可以先登记，再绑定观测源。目前两条机械臂反馈源是 `arm_A`（相机右侧）和 `arm_B`（相机左侧），USB 枚举只说明系统识别到设备。

运行时和存储设置随项目版本管理。推理注册表保存在 `var/dozo/integrations/adapters.sqlite3`。新 Python 运行时需固定包版本，并纳入研究主机发布配置。**Hugging Face imports** 处理数据与权重下载，安装 Python 包是单独的发布操作。[运行时配置](../configs/project/adapter-registry.json) · [硬件清单与角色](project-operations.zh-CN.md)

## 接入一个新的传感器并上报数据

先在 **Hardware → Library** 添加型号，再在 **Hardware → Devices** 登记设备，例如设备 ID 为 `bench-scale-01`。编辑设备，选择 **External observation publisher**，来源 ID 填 `bench-scale`，系统将它绑定为 `external:bench-scale`。开始发布前，在 **Hardware → Status** 打开这个实例并保存。设备 ID 决定请求路径，绑定的来源标识用于核对发布者。工作单元编辑者或管理员可提交采样，工作单元查看者可从 **Integrations → Hardware telemetry** 或读取接口查看结果。采集机和 Simulation Computer 的时钟应同步。Simulation Computer 持久化最后一条已接受的采样，按采集时间计算何时过期。

下面用已登录的 Python HTTP 会话演示。将 `origin` 设为 DOZO 网址的协议、地址和端口，`session` 为已有登录态的 requests 会话。实际驱动应传入采集时间和设备真实测量值。

```python
import time

sample = {
    "source": "external:bench-scale",
    "sampled_at": time.time(),
    "ttl_s": 5,
    "frame": "bench",
    "measurements": {
        "mass": {"value": 0.42, "unit": "kg"},
        "force": {"value": [0, 0, 4.12], "unit": "N"},
    },
}
path = "/api/hardware/observations/bench-scale-01"
response = session.post(origin + path, json=sample, headers={
    "Origin": origin, "X-Dozo-Workspace": "workcell",
}, timeout=5)
response.raise_for_status()
print(session.get(origin + path, timeout=5).json()["state"])
```

质量为一个标量，力为三维向量，均相对工作台坐标系。更新采样时推进时间戳，原样重试同一条记录不会重复写入。绑定期间需保持通道名、单位、坐标系和向量长度一致。验收时停发五秒并刷新，网页会显示 **Expired**，仍可查询最后的采样。默认最多 32 个通道、每个向量 64 个值、单次请求 16 KiB、有效期最多 300 秒。这个接口只接收观测数据。[硬件配置](../configs/project/hardware-observations.json)

### 试用一个预训练句向量模型

在 **Hugging Face imports → Import from Hugging Face** 选择 **Model**，仓库填 `sentence-transformers/paraphrase-MiniLM-L3-v2`，版本填 `4ca70771034acceecb2e72475f72050fcdde4ddc`。逐行粘贴以下文件名，即可下载 Safetensors 权重及相应的分词器和池化配置。

```text
1_Pooling/config.json
README.md
config.json
config_sentence_transformers.json
model.safetensors
modules.json
sentence_bert_config.json
special_tokens_map.json
tokenizer.json
tokenizer_config.json
vocab.txt
```


### Hub 快照的完整性

每个导入文件保存 SHA-256 摘要。首次读取时在同一个文件描述符上校验全部内容，再用它返回请求的区段。后续区段在文件标识、长度和修改信息相同时复用校验结果。复用固定提交的快照时会校验选中的文件。若发现损坏，当前工作区中引用该快照的所有就绪导入均记录错误。重新提交同一仓库、提交号和文件列表即可修复。下载程序校验替换内容后，原来的导入记录恢复可用。

[机器人学习接入手册](../dozo/robot_learning/README.zh-CN.md)提供策略注册、托管训练、场景决策与真机部署接口的示例。
