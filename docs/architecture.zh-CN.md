# DOZO 平台架构

DOZO：面向物理人工智能研究的开源平台，由 CyPhAI Labs 开发。一次实验可以从硬件采集进入仿真，经过数据和训练，再回到评测和已调试工作站上的部署。三个研究方向共用这套记录。架构的分界取决于谁负责推进物理时间。一次原生控制推进一个仿真步。Agent 做一次决策，可能只查询一个像素，也可能执行多步动作。OpenVLA 需要某个时刻的一张图和任务指令。世界模型则需要前后两帧，以及真正导致状态变化的控制量。

| 目录 | 负责什么 | 新功能放在哪里 |
| --- | --- | --- |
| [dozo/core](../dozo/core) | 相机帧、公开观测、相机几何。只导入观测类型时仅依赖 Python。 | 新的相机投影计算放在这里。 |
| [dozo/simulation](../dozo/simulation/robodojo.py) | 共享观测、控制与记录约定。RoboDojo 模块可从兼容归档读取相机和控制数据。 | 另一个后端支持相同操作时，在这里加连接器。 |
| [agentic_robotics](../dozo/robot_learning/policies/agentic_robotics) | 组织示范、模型提示和工具，验证决策，根据反馈选择下一步。 | 新增 Claude 或 GPT 的调用方式只涉及策略侧。 |
| [vla](../dozo/robot_learning/policies/vla/openvla/openvla_inference.py) | 从一帧图像和任务语言产生动作 token，并还原训练数据集单位下的动作。 | 加检查点解码器，或为具体机器人设计动作映射。 |
| [world_action_model](../dozo/robot_learning/world_models/transitions.py) | 读取原生 RGB 和控制量的转移样本，实现抓取状态与双臂受控关节状态的残差线性基线。 | 增加未来帧损失函数或按 episode 切分数据。 |
| [evaluation](../dozo/robot_learning/evaluation) | 运行留出动作评测和机器人基准，记录任务、协议与指标分母。 | 加入新的匹配案例，或定义分母明确的指标。 |
| [simulation](../simulation)、[jetson](../jetson)、[web](../web) | 主机启动脚本、GPU 占用管理、Isaac/MuJoCo 工作台实验、视频流、服务和网页。 | 更换网页预设、主机端口或工作台模型。 |
| [dozo/model_arena](../dozo/model_arena) | 管理基准、来源证据、榜单导入和本地评测快照。 | 新的榜单解析器和证据测试归到这里。 |
| [dozo/assistant](../dozo/assistant) | 管理会话、设置、工具权限与调用模型的 Node 进程，后者在 `runtime/` 独立锁定和构建。 | 参见[工具与 Pi 扩展约定](contributing.zh-CN.md#扩展科研助手)。通过 HTTP 接口验证。 |
| [dozo/hardware/deployment](../dozo/hardware/deployment) | 管理真机试验包、标定校验、推理通信与执行回执。 | 设备站运行试验和驱动，研究主机加载检查点并提供推理。 |
| [workbench/src](../workbench/src) | 浏览器操作界面。导航由页面外壳管理，空间、相机、仿真、设置、记录和助手各有自己的视图目录。 | 控件跟随功能存放，HTTP 适配保留在 [web](../web)。 |
| [configs](../configs)、[third_party](../third_party) | 项目路径、数据清单、实验参数，以及按提交锁定的官方代码。 | 原生 IK 限幅改共享仿真配置，模型名称改 Agentic 配置。 |

三条算法方向的正式导入路径分别是 `dozo.robot_learning.policies.agentic_robotics`、`dozo.robot_learning.policies.vla` 和 `dozo.robot_learning.world_models`。训练配方 ID、数据字段和实验目录独立于 Python 包名。

## 从策略到可复查的实验记录

研究主机上的仿真器产生运行 ID、观测帧、实际执行的控制和原生测量。网页用同一个 ID 管理直播、回放和数据。Isaac 抓取还保存模型决策、原生评分和接触轨迹。VLA 方向负责训练和检查点推理。世界动作模型方向负责转移数据与数值动力学基线，其中抓取基线根据实测状态预测，双臂关节基线还使用实际施加的控制量。共用启动器只展示已有可运行适配器的任务、后端和方法组合。

运行库和[归档分析](../web/workbench_insights.py)吸收了此前 PAI 与 PAIDataHub 的设计，在同一方法和模型分组内对有明确结果的试验计分，并逐字段统计缺失。导出 CSV 时每一行保留原始运行 ID，可回查相应结果和轨迹。统计在 研究主机的网页服务进程内完成。[工作台使用手册](workbench.zh-CN.md)

## 从实验归档到模型检查点

Data、Training 和 Simulation 使用同一组原始运行 ID。`dozo/data` 管理原始输入、通道字段、版本发布、按实验切分和批量读取。`dozo/training` 管理训练方法、排队、逐轮指标和模型继承关系。独立工作进程执行训练，研究主机的网页服务提供浏览和提交入口。新增数据通道或训练方法都能在 Python 中独立测试。[模块边界和扩展示例](data-training.zh-CN.md)

## 同一条观测怎样服务三个方向

1. 连接器按每台相机的标定校验 RGB。标定分辨率按 `[W,H]` 排列，数组按 `uint8[H,W,3]` 排列。Agent 收到无损 PNG 和公开状态。物体真值和评测器内部字段不会进入提示。
2. OpenVLA 的 `--observation` 接收原生步目录，默认选顶视相机 `cam_high`，并从记录读取任务指令。需要先配置研究手册中的 OpenVLA 环境和检查点。预测给出该训练数据集单位下的动作，接入机械臂还需要对应的动作映射。
3. 世界模型用 `transitions()` 逐条读取已经结束的 episode，输出 `(t, RGB_t, action, RGB_t+1)`。其中 `action[14]` 依次是左臂六个关节目标和夹爪目标，再接右臂的七个量。被拒绝且未执行的动作产生零条样本。缺帧、跳步会显式报错。

在已安装的 DOZO 运行目录中可这样使用。

```bash
cd /opt/dozo/current/runtime
sim="$DOZO_ROOT/var/runs/$ARCHIVE_RUN_ID/sim"
python -m dozo.robot_learning.policies.vla.openvla.openvla_inference --observation "$sim/observations/000000" --camera cam_high
```

```python
import os
from pathlib import Path
from dozo.robot_learning.world_models.transitions import transitions

sim = Path(os.environ["DOZO_ROOT"]) / "var" / "runs" / os.environ["ARCHIVE_RUN_ID"] / "sim"
t, rgb, u, next_rgb = next(transitions(sim))
print(t, rgb.shape, u.shape, next_rgb.shape)  # 0 (480,640,3) (14,) (480,640,3)
```

## 配置与部署


网关地址和硬件接入信息由[私有安装配置](site-setup.zh-CN.md)提供，算法参数位于 `configs/robot_learning/`。可选的设备站独立管理访问权限和存储。[构建、验证和升级](project-operations.zh-CN.md)

## 世界迁移的证据与执行

Scene Studio 用工作区内的世界家族把原始观测、不可变场景版本和实验串起来。家族在 SQLite 里保存原始 RGB-D 和几何检查，按版本追加的事件引用已有的仿真运行、检查点、事前评测预约和真机证据。网页后端在登记结果和签发交接包前核对资源权限、原生计划摘要和工作台标定。关闭浏览器后可从原记录继续。[操作指南](world-transfer.zh-CN.md)

```mermaid
flowchart LR
    Camera[Archived observation] --> Family[World family and scene revisions]
    Family --> Engines[Native task and contact measurements]
    Engines --> Splits[World-split demonstrations]
    Splits --> Registry[Training job and frozen checkpoint]
    Registry --> Eval[Prospective native evaluation]
    Eval --> Package[Instance-bound handover]
    Package --> Station[Commissioned ROS station]
    Station --> Evidence[Physical trace and operator verdict]
    Evidence --> Family
```

共享场景层管理几何、相机投影、任务身份、示范生成与评分。VLA 模块训练并输出动作。现场站负责观测、运动限幅、本地停止和实测反馈。科研助手能从已记录的开发集失败提出新候选，封存评测和物理执行由独立入口管理。扩展新任务时需要提供版本化的任务标识、观测和动作约定、示范控制器与原生评分。接入新的机器人本体时需要实现带独立反馈的现场适配器并完成调试。[共享场景](../dozo/scenes) · [硬件适配器](../dozo/hardware)

[机器人学习接入手册](../dozo/robot_learning/README.zh-CN.md)提供策略注册、托管训练、场景决策与真机部署接口的示例。
