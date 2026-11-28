# 在 DOZO 中开发机器人学习方法

[English guide](README.md)

策略把观测转化为决策或动作。世界模型根据当前状态以及可选的已执行动作，预测后续状态或观测。岭回归这样的通用学习算法可以被两者复用。[注册表](../../configs/robot_learning/methods.json)分别记录研究方向、接口和实际支持的能力。运行 `python -m dozo.robot_learning.registry` 可以列出当前方法，无需加载权重。

| 目录 | 职责 |
| --- | --- |
| [policies/agentic_robotics](policies/agentic_robotics) | Agentic Policy Base 校验模型选择的工具，World Learning 根据相机观测学习动作轨迹。 |
| [policies/vla](policies/vla) | OpenVLA 拥有独立的解码、数据适配、微调和推理代码。π0.5、小米 Robotics 1、MolmoAct 2 各有原生训练适配器。WALL-OSS-1 当前仅登记模型资料。 |
| [world_models](world_models) | 残差线性世界模型预测抓取状态或施加控制后的关节状态。 |
| [algorithms](algorithms) | 多个策略或世界模型可复用的学习、优化算法，例如岭回归。 |
| [datasets](datasets) | 对齐图像与动作、校验文件、按回合划分训练与验证集。平台数据目录负责权限和版本管理。 |
| [training](training) | 统一的策略微调入口和上游训练适配器。任务队列负责 GPU 分配、取消、指标和检查点留存。 |
| [evaluation](evaluation) | 离线评测与仿真基准。每个评测器按自身支持的模型及动作协议接收检查点。 |
| [deployment](deployment) 与 [robots](robots) | 加载策略、校验动作建议、接入机器人驱动。仿真与真机使用同一策略接口，现场控制器负责执行。 |
| [配置](../../configs/robot_learning) | 项目统一管理默认配置和站点注册信息。新站点的私有模型服务配置放在 `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json`。 |

模型专属文件和对外接口使用模型名，例如 `openvla_inference.predict_openvla_action`。局部变量用 `joints_rad` 这样的名称表达含义与单位。加入 ACT 或 Diffusion Policy 时，可各建一个策略包，随实际实现登记能力、补充对应测试。

## 接入自己的图像动作策略

[RGB 线性策略示例](../../examples/policies/rgb_linear)是一个可独立安装的 Python 包。它根据图像平均颜色和偏置拟合单条示范指令，适合验证接入流程。示例支持训练和仿真推理。

1. 将审查过的代码打包，在 `dozo.robot_policy.v1` 下声明与方法 ID 同名的入口，并固定发行版本。[包配置示例](../../examples/policies/rgb_linear/pyproject.toml)
2. 根据声明能力实现 `finetune(config, run)` 和 `load_policy(run)`。微调进程通过 `CUDA_VISIBLE_DEVICES` 获得已分配的 GPU，从 `run/inputs` 读取固定版本的示范。正向 RGB 图像为 `uint8[T,H,W,3]`，动作是世界坐标系下的七维向量，依次为米制 XYZ 平移、弧度制旋转向量和二值夹爪，−1 张开、+1 闭合。按完整回合划分训练和验证集。[示范读取器](datasets/scene_demonstrations.py)
3. 每次训练更新向 `metrics.jsonl` 追加一行，记录递增的整数 `step`。在 `checkpoint/` 中写入登记文件名对应的非空权重，在 `checkpoint/normalization.json` 声明动作协议。在 `report.json` 记录步数和指标。为指标注明含义及单位。队列计算文件摘要供后续评测和部署核对。[训练示例](../../examples/policies/rgb_linear/rgb_linear_policy.py)
4. 推理加载器每次会话运行一次，返回接收 PIL RGB 图像和指令字符串的函数。函数输出 `{"action": [dx, dy, dz, rx, ry, rz, jaw]}`。离散动作策略还可以返回七个 `token_ids` 及七维 `normalized`。平台会校验维度、数值是否有限、夹爪编码。
5. 在研究主机指定的 CUDA 训练解释器中安装包，然后对正式服务使用的配置目录注册[站点扩展](../../examples/policies/rgb_linear/extension.json)。从源码目录执行示例命令：

```sh
"$TRAINING_PYTHON" -m pip install --no-deps ./examples/policies/rgb_linear
python -m dozo.robot_learning.registry --register examples/policies/rgb_linear/extension.json
python -m dozo.robot_learning.registry
```

已部署环境从研究主机安装目录下的 `runtime/` 执行注册命令，并传入扩展 JSON 的绝对路径。训练解释器未安装 pip 时，使用该 CUDA 环境已有的包安装工具。

6. 在 **Training** 选择 **RGB linear scene policy**、已保存的示范和 GPU。完成后可回到同一场景选择该检查点进行闭环测试。平台固定策略注册信息、数据和输出文件摘要。使用新 ID 可以并存不同版本。经过现场验收、满足设备动作约定的策略才应声明 `deploy`。真机交接还会验证参考场景回放、工作区权限、设备绑定、标定和现场确认。[真机部署手册](../../docs/physical-station.zh-CN.md)

扩展文件含 `method`，可选配套的 `recipe` 和 `training`。方法描述包括标识、发行包与版本、类型、方向、接口、能力和权重文件名。配方提供页面名称和关联的策略。训练配置记录初始模型版本、数据协议和超参数。注册会原子写入 `configs/robot_learning/extensions/<id>.local.json`。重复注册相同内容会返回已有记录；修改同 ID 的内容会被拒绝。独立运行的数值适配器也可使用[向量推理协议](../../docs/inference-adapters.zh-CN.md)。
