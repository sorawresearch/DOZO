# 评测机器人策略检查点

打开 **Training → Manage runs**，选中已完成的 OpenVLA 微调，点击 **Run benchmark** 并选择套件。系统加载这次训练运行保存的基础模型、LoRA 适配器和归一化参数。每次评测生成独立编号，保留之前的成绩、轨迹和回放。

原生 LIBERO 运行期间，**Task benchmarks** 面板在 **Live simulator camera** 中显示本次评测的 RGB 观测，同时显示任务、初始状态和步数。画面按 `progress_interval_steps` 采样，冒烟配置为每五条动作更新一次。结束后画面切换为 **Episode replay**，可以通过 **Recorded episode** 选择回合并拖动播放进度。离线动作评测使用已录制的示范帧。

| 想回答的问题 | 选择的套件 | 实际测量 |
| --- | --- | --- |
| 面对留出的示范，微调后预测下一步动作更准确了吗？ | [Held-out actions](../configs/evaluation/libero-heldout-actions.json) | 在相同的预留图像和任务指令上，分别重新运行基础模型和微调策略。 |
| 微调策略真的能把碗放到盘子上吗？ | [Spatial smoke](../configs/evaluation/libero-spatial-smoke.json) | 两次原生仿真闭环。一只碗起初位于盘子和小模杯之间，另一只起初位于桌面中央。 |
| 换其他摆放位置还能完成吗？ | [Spatial coverage](../configs/evaluation/libero-spatial-coverage.json) | 全部十条官方空间任务各跑一个固定初始状态。最多产生 2,200 次模型决策。 |

随仓库提供的快速微调配置涉及前两项任务，共四条训练示范，每个任务各留出一条完整示范。六帧留出观测可以验证数据、检查点和推理链路。两次闭环试验中，一个结果变化就会使总成功率变化 50 个百分点。估计策略的整体成功率需要在每项任务下运行更多独立初始状态。OpenVLA 上游标准评测默认每个任务运行 50 次。[官方评测代码](https://github.com/openvla/openvla/blob/c8f03f48af692657d3060c19588038c7220e9af9/experiments/robot/libero/run_libero_eval.py)

## 怎么读指标

每次离线推理输入一张 RGB 图和一条指令。原生示范图像为 `uint8[T,128,128,3]`，与同一时刻的 `[T,7]` 动作配对。离线示范和仿真相机均将原始图像旋转 180° 一次。策略输出含三个平移控制分量、三个旋转控制分量和一个夹爪开合值。原生控制范围是 `[-1,1]`，其中夹爪 `-1` 表示张开。解码沿用由训练示范估计、保存在检查点中的归一化参数。这里的误差单位是控制器指令；要得到厘米或角度误差，需要独立测量末端实际位姿。[数据适配器](../dozo/robot_learning/policies/vla/openvla/openvla_libero.py)

| 指标 | 含义 |
| --- | --- |
| Token accuracy | 自回归生成的位置上与目标动作 token 相同的数量，除以留出帧数的七倍。缺失维度计错。 |
| Valid action fraction | 能解码出完整 7 维指令的帧占比。报告中同时保留微调策略输出无效的次数。 |
| Translation / rotation RMSE | 分别在有效预测的三个平移分量或三个旋转分量上，汇总平方误差并计算均方根。 |
| Gripper accuracy | 在能解码的帧中，预测的原生夹爪开合符号与示范一致的比例。 |
| Inference latency | 当前观测生成动作所需的毫秒数。仿真平均耗时覆盖已被环境执行的有效指令。 |
| Native task success | 每步执行后由 LIBERO 检查 BDDL 任务目标。步数耗尽时仍未达标、或策略给出无效动作，均计为任务失败。仿真器或推理进程异常单独记录。 |
| Coverage / mean episode steps | 已得出成绩的回合数与计划回合数，以及有成绩回合的平均执行步数。读成功率时同时查看覆盖率和异常数。 |

**Benchmarks** 和 **Compare** 按检查点和套件显示最近一次评测。离线评测可能先显示 **Running**，稍后才有成绩。在 **Benchmarks → All suites → Export CSV** 导出的文件中，每个成绩列都标明指标和单位。成功率与 token 准确率使用 0 到 1 的小数，π0.5 的平移 RMSE 使用 LIBERO 原生控制器单位。缺测单元格留空，实测零值保留为 `0`。相邻的运行编号和状态可用于核对是哪次评测。

## 仿真画面、动作与回放

Simulation Computer 上的模型进程加载经过校验的基础模型和微调权重。另一个本地进程使用原有的 LIBERO 环境运行 MuJoCo，从固定初始状态复位后先静置十步。每次决策时，仿真器将当前相机图像发给模型，模型输出原生 7 维动作。环境执行后返回新图像、原生目标判定和奖励。每回合的 H.264 回放含初始画面和后续每一帧。离线评测直接从示范读取图像，得分描述动作预测表现。


## 配置字段

| 字段 | 示例与作用 |
| --- | --- |
| `schema_version`、`suite`、`label`、`description`、`kind` | 版本为 1。稳定套件编号例如 `libero-spatial-smoke`，页面显示名称与范围，执行类型为 `simulation` 或 `offline`。 |
| `native_suite`、`tasks[].index`、`tasks[].id`、`tasks[].label` | 套件为 `libero_spatial`。快速闭环使用官方索引 0、2，启动时要求索引匹配保存的原生任务 ID。短名称用于页面显示。 |
| `initial_states`、`seed` | `[49]` 指每个任务的第 50 个官方初始状态。`seed=0` 用于环境复位。仿真初始状态序号与示范回合编号属于不同集合。 |
| `settle_steps`、`max_steps` | 开始时以张开夹爪的空动作静置 10 步；每回合最多执行 220 次模型动作。 |
| `camera_size`、`replay_fps` | 输入 128×128 RGB 画面，与训练示范原始分辨率一致。回放每秒 20 帧。 |
| `progress_interval_steps`、`simulator_timeout_s` | 每执行五个动作刷新当前回合进度；等待原生相机或动作响应最多 90 秒。 |
| `environment.python`、`source`、`source_commit` | 原生解释器为 `/opt/dozo/envs/libero/bin/python`，复用 `/opt/dozo/third_party/libero` 下固定版本的 LIBERO。启动前校验提交与受 Git 跟踪的文件。 |
| `environment.config_dir`、`mujoco_gl` | `/opt/dozo/configs/libero` 指定 BDDL、资源和初始状态路径。`egl` 允许在无图形桌面的服务器渲染。 |
| 离线套件的 `split` | `validation` 使用训练快照中已记录的任务、示范回合与帧号。评测前会核对实际示范文件哈希和归一化参数。 |

## 重现实验

从网页提交可预留 GPU，并绑定父检查点、配置和文件哈希。在评测详情可逐任务查看成绩、回放和动作。仿真侧写入 `benchmark.json`、`episodes.jsonl`、`actions.jsonl` 和 `replays/*.mp4`。离线套件的 `actions.jsonl` 含帧号、基础或微调标签、目标/预测动作及 token。若需在空闲的 GPU 上用脚本单独复现，将 `parent` 改为已完成的训练运行目录，输出选择一个新目录。

```bash
cd /opt/dozo/current/runtime
parent=/opt/dozo/current/var/dozo/vla/runs/REPLACE_WITH_TRAINING_RUN_ID
out=$(mktemp -d)
/opt/dozo/.openvla-venv/bin/python -m dozo.robot_learning.evaluation.robot_benchmark \
  --config /opt/dozo/current/configs/evaluation/libero-spatial-smoke.json \
  --checkpoint "$parent" --output "$out"
```

[English manual](robot-benchmarks.en.md) · [数据与训练手册](data-training.zh-CN.md)

## 模型榜如何核验本地成绩

本地榜单会核对每次已完成运行的评测配置、原始报告和父检查点。OpenVLA 的基础模型和微调模型必须分别覆盖验证集中的每一帧，每帧仅出现一次。π0.5 的预测必须覆盖留出示范的全部指定帧。平台会根据保存的逐帧动作重新计算 token 准确率或平移 RMSE。闭环评测须覆盖每种计划的任务和初始状态组合，各一次。历史资料不完整的测量会保留并标为未排名；数据不一致的记录可在 **Runs without a scored result** 中查看。查看或取消评测都需要同时具备对该次评测和父检查点的工作区访问权限。

## π0.5 留出轨迹的连续动作评测

在 **Model arena → Lab · ours** 点击 **Run benchmark**，选择 π0.5 检查点和 **π0.5 · LIBERO held-out continuous actions**。**Training → Manage runs** 提供同一入口。工作区编辑者可选择一张 GPU 提交。OpenPI 公布的推理显存要求是大于 8 GB，平台按此下界检查所选卡。该套件已在一张 24 GiB RTX 3090 上验证，JAX 默认预留显存的 80%。在 Simulation Computer 上，评测使用父检查点固定的训练环境、代码版本和分词器。

当前协议仅接收通过 DOZO 官方第 0 条示范子集微调的 π0.5 检查点。评测使用另一条 284 帧的官方示范，从第 1 条轨迹取第 0、141、283 帧。输入包括两张 RGB 图像、八维状态和任务指令。模型每次产生形状为 `[10,7]` 的动作序列，取第一个命令和该帧标注比较。平移与旋转 RMSE 均使用 LIBERO 控制器的原生坐标单位，越小表示误差越小。夹爪指标表示开闭符号一致的帧比例。单条留出轨迹测量本地模仿误差。闭环任务成功率及发布方预训练数据覆盖情况需要独立验证。

新机器从工程的 Python 包目录执行一次下列命令，获取该套件的两个留出数据文件：

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.evaluation.pi05_heldout --prepare --config ../configs/evaluation/pi05-libero-heldout-actions.json
```

配置文件固定发布方版本和两个文件的摘要，数据保存在统一模型存储的 `datasets/pi05-libero-heldout` 子目录。每次运行都会核对输入、父检查点、发布方实现版本和训练时保存的归一化数据，噪声按帧固定。评测报告记录数据划分、帧编号及指标。动作记录包含实际预测和目标值。取消的运行仍可在历史中查看，GPU 会释放。[官方数据版本](https://huggingface.co/datasets/physical-intelligence/libero/tree/a4336d589d589045d1c56423ffdf3b88a0e19b1f) · [评测套件配置](../configs/evaluation/pi05-libero-heldout-actions.json)
