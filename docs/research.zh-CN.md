# 运行自研策略

基础策略读取带名称的 RGB 图像、状态和任务说明。决策模型提出一次工具调用，环境校验参数并执行适用的动作，再返回反馈和新的观测标识。终止与结果由评测器记录。[策略循环](../dozo/robot_learning/policies/agentic_robotics/agentic_policy_base/agentic_policy_loop.py)

## 从 CPU 开始

```bash
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

示例图像的形状为 `uint8[48,64,3]`，指点工具使用列、行顺序。第一次未命中，第二次根据反馈找到目标。要使用真实决策模型，请在本地配置服务凭据并明确选择自己账号可用的模型。

```bash
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider openai --model "$OPENAI_MODEL"
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider anthropic --model "$CLAUDE_MODEL"
```

## 从策略决策到实测结果

在 **Simulation** 选 Isaac 桌面抓取任务和 **Agentic Policy Base**，运行含反馈的策略循环。选择视觉目标后执行固定控制器是另一种方法；请比较原生接触、抬升、保持时长及真实动作记录。为每次运行保存模型标识、任务和场景版本，现场地址、凭据与图像留在自己的安装中。

三条方向复用仿真与数据基础设施。[VLA 指南](foundation-training.zh-CN.md)介绍检查点和微调；[世界动作模型](../dozo/robot_learning/world_models/README.md)读取连续帧与实际施加的控制量。[配置](configuration.zh-CN.md) · [场景编辑器](scene-studio.zh-CN.md)
