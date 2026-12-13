# 从抓取失败回放学习

## 实验步骤

准备已保存的 RoArm-M3、黄色积木和固定相机场景。策略观察初始 RGB 中黄色目标的图像中心及机械臂底座关节角。模型在 GPU 上使用专家示范拟合，从这些观测直接预测六个关节的目标序列，由原生关节伺服执行。专家生成标签时可以读取方块位置，模型推理时既读不到目标的原生坐标，也不使用逆运动学求解器。此策略适用于静止目标、相近视角及黄色目标可见的场景。

1. 默认先在同一布局用三个不同的手臂初始姿态录示范，训练基线策略。在八个开发布局运行基线。
2. 视觉 Agent 查看真实仿真失败回放的起始、闭爪及最终画面，并结合抬升及接触结果选择要补充示范的布局。开发阶段会将模拟画面提交到配置的模型提供方。如果已全部通过，系统记录无需修正。Agent 看不到封存布局的画面。
3. 在 Agent 选出的失败布局附近增加七条专家示范，同时用同等数量的随机新增示范训练对照策略。记录修正假设、适用条件和开发集验证。这里采用在失败布局附近重新录制专家示范的方式；完整的回合内 DAgger 重标注和 ACT/Diffusion Policy 属于其他训练方法。
4. 冻结模型后，在事先登记的八个未知布局中各用两种初始姿态测试三种模型。新重建场景还可生成六个不同的表亲布局，加入拟合后的滑动摩擦并把保持时长延长到 1.5 秒。分别报告布局数、运行次数和成功次数。

## 运行与复用

在新的私有目录保存原生 MuJoCo 抓取场景的 `reference-plan.json`，复制 `configs/robot_learning/policies/agentic_robotics/world_learning/world-learning.json` 到该目录。研究主机需要原生 MuJoCo 环境、FFmpeg、Torch CUDA 和已经登录的 Agent 客户端。依次执行 `commit`、`develop`、`heldout`。第一个阶段封存划分、配置与参考场景。开发阶段保存模型和技能，评测阶段只允许启动一次。中断的评测保留预留记录。再次运行请使用新的研究 ID。仿真和拟合使用研究 GPU 租约，训练产物只含数值参数，可直接用 NumPy 读取，无需 pickle。`results.json` 列出各试次成绩、检查点标识、引擎版本以及原生回放和轨迹的校验和。每个试次包含真实原生回放、关节动作、接触轨迹及抬升指标。

`integrated` 阶段接受由 `dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_integration.sealed_cousins` 根据已登记迁移种子生成的 `--external-plans FILE`。它绑定已验收的相机重建、物理拟合和实际生成的原生表亲场景，用同一组检查点评测新世界族，并对整个延长保持阶段计分。复用时载入已冻结、通过开发集门槛的权重，为操作者选定的一个仿真场景提供原生计划和新的输出目录，产生独立记录。请查看封存评测成功率，再判断技能适合哪些新布局。

| 配置 | 含义与默认值 |
|---|---|
| `schema`、`task`、`engine` | 契约版本、黄色积木任务、MuJoCo 引擎。 |
| `seed` | 随机种子 261132。由它派生各组布局和初始姿态。 |
| `base_examples`、`development_layouts`、`corrective_examples` | 初始示范 3 条、诊断布局 8 个、纠正示范预算 7 条。 |
| `heldout_layouts`、`integrated_layouts`、`repetitions` | 首次封存布局 8 个、迁移布局 6 个、每布局配对测试 2 次。 |
| `base_radius_m`、`radius_m` | X/Y 布局偏移上限。默认基线固定位置；开发与常规评测分别在 X ±12 mm、Y ±23 mm 范围取样。 |
| `corrective_jitter_m` | 失败附近补录示范时各轴偏移最多 1 mm。 |
| `image_size_px`、`replay_stride` | 相机 320×240，每两个动作帧保存一个视频帧，每个物理小步仍完整记录接触。 |
| `feature_ridge` | 标准化特征系数的正则强度 0.015。截距不受惩罚。 |
| `skill_minimum_dev_success_fraction` | 开发集成功率达到 0.75 时允许后续独立复用，留出结果另列。 |
| `extended_hold_s` | 迁移和独立复用比默认 1 秒保持额外增加 0.5 秒。 |

技能复用借鉴 Real2Worlds2Real 的策略工作站：开发证据、复核技能、冻结模型和封存评测是分开的。DOZO 里这条回路叫 World transfer。[借鉴的策略工作站](https://github.com/real2worlds2real/real2worlds2real/tree/b329d852320776aadfd41ad806c0f7075c2d2f7f/policy_development)

## 研究主机命令

```bash
research=/opt/dozo/current
study=/path/to/new/study
export PYTHONPATH="$research/runtime"
native="$research/.mujoco-venv/bin/python"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign commit "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign develop "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign heldout "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign reuse "$study" --root "$research" \
  --reuse-plan /path/to/new-scene-plan.json --reuse-output /path/to/new-reuse-trial --reuse-seed 31
```
