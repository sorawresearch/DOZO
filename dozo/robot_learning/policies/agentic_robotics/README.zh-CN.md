# Agentic Robotics

[基础策略](agentic_policy_base/agentic_policy_loop.py)读取公开状态和带名称的图像，由模型提出一个工具调用。执行前核对参数与观测编号，随后将环境的执行回执交给下一轮。任务结果由环境测量。[英文说明](README.md)

## 本地试跑

安装 Pillow 和 jsonschema 后，在仓库根目录运行下面的 CPU 示例。程序生成一张图片，第一次选择失败，第二次根据反馈找到了黄色积木。

```sh
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

## 配置自己的模型

在[默认策略配置](../../../../configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json)旁创建仅供本地使用的 `policy.local.json`。填写本机要覆盖的字段，其余继承默认值。重启研究服务后，网页会显示新的模型选项。每个已提交的实验保留当时的配置快照。凭据保存在工作进程的私有环境中。

| 参数 | 用法 |
| --- | --- |
| provider | 选择已登录的终端客户端 codex，或通过 API 调用 openai、anthropic。 |
| model | 现场账号有权使用、支持视觉输入的完整模型 ID。新安装时留空，首次模型调用前填写。 |
| models | 可在仿真页另外选择的模型 ID 数组，使用同一个 provider。网页会自动加入默认模型。例如可填写 `["ANOTHER_MODEL_ID"]` 并替换为自己的模型。 |
| codex_bin | 客户端的可执行文件路径，默认在 PATH 中查找 codex。 |
| effort | 客户端的推理强度，例如 medium；其他供应商按各自默认值运行。 |
| episode_wall_time_s | 每次实验的墙钟时限，也是请求最大等待时间。180 表示三分钟。 |
| max_decisions | 可提出的动作次数上限，拒绝的动作也占一次。6 表示最多六次；null 表示只使用环境时限。 |

使用 OpenAI 或 Anthropic 时，分别提供环境变量 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`。使用 Codex 时，工作机需有已登录的客户端，支持只读临时会话、图像附件、禁用工具和结构化输出。

[Isaac 抓取任务](isaac_grasp.py)是用于演示的任务绑定；[目标像素选择](grasp_target.py)接收相机名称、PNG 或 JPEG 以及待选目标的描述。[双臂归档重放](episode.py)可用已导入的 RoboDojo 记录复查控制回执。接入其他场景时，明确相机坐标、观测字段、允许动作、回执和成功判据，再绑定到同一个策略循环。
