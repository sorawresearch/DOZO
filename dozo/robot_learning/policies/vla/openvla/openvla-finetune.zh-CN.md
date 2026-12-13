# OpenVLA 微调和动作评测

示例使用官方 OpenVLA-7B 权重，以 bfloat16 精度冻结基础模型，训练 LoRA 适配器。每条记录含一张相机图像、任务指令和同一时刻的 LIBERO 末端执行器控制命令。单卡示例用 24 条训练样本执行 12 次参数更新，再用相同的 6 条留出样本比较基础模型和保存后的适配器。

## 复现环境

在 GPU 工作机使用独立的 Python 3.10 环境安装锁定的依赖。安装根目录、权重缓存与数据集位置由本实验室设置。下面的命令从 DOZO 源码目录执行。

```bash
python3.10 -m venv .openvla-venv
P="$PWD/.openvla-venv/bin/python"
"$P" -m pip install --extra-index-url https://download.pytorch.org/whl/cu121 -r dozo/robot_learning/policies/vla/openvla/openvla-requirements.txt
"$P" -m dozo.robot_learning.policies.vla.openvla.openvla_prepare --config configs/robot_learning/policies/vla/openvla/finetune.json
```

准备命令会检查固定版本的权重及数据文件摘要。在[训练配置](../../../../../configs/robot_learning/policies/vla/openvla/finetune.json)中选择存储位置。已有文件与期望摘要一致时可以复用。[OpenVLA 权重](https://huggingface.co/openvla/openvla-7b) · [LIBERO 官方示范](https://huggingface.co/datasets/yifengzhu-hf/LIBERO-datasets)

可在 Training 页面提交受管理的训练运行。独立调试时指定新输出目录。

```bash
HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false "$P" -m dozo.robot_learning.policies.vla.openvla.openvla_finetune \
  --config configs/robot_learning/policies/vla/openvla/finetune.json --output ./var/openvla-manual-001
```

## 配置参数

| 参数 | 含义与例子 |
| --- | --- |
| `schema_version` | 版本 1 使用无权重衰减的 AdamW，每条样本监督 7 个动作词及结束符。每张 GPU 每次前向处理一条样本。训练可使用单卡，也可以在任务预留的多张 GPU 上用 PyTorch DistributedDataParallel（DDP）并行。 |
| `checkpoint`、`base_revision`、`source_tree_sha256` | 本地模型目录、上游模型提交、规范化文件清单摘要。加载前核对权重及可执行模型代码。 |
| `dataset_root`、`dataset_revision`、`dataset_sha256`、`tasks` | 原生 HDF5 所在目录、官方数据版本、每个任务的文件摘要及任务列表。文件名为 `<task>_demo.hdf5`。 |
| `train_episodes`、`validation_episodes` | 各任务采用的完整示范编号。默认每个任务用 0、1 训练，2 验证。配置中重复或跨组重合的示范会被拒绝。 |
| `train_frames_per_episode`、`validation_frames_per_episode` | 每回合等距采样的帧数，包含首尾。默认每条训练示范取 6 帧、验证示范取 3 帧。 |
| `scene_frame_cache_bytes` | 单进程或单节点 DDP 作业为选中 RGB 帧保留的临时磁盘字节数。场景与世界配方默认 134217728 字节（128 MiB），设为 0 可关闭。最多保留 32 段回合的索引，优先回收最久未使用项。单回合选帧超过限额时使用一个整段临时文件，原始文件校验和旧式 Fortran 排列解码可能额外占用短期空间。缺少此字段的历史冻结配方沿用原来的单回合读取方式。 单节点 DDP 监督进程先为预算内能放下的训练回合建立一份只读选帧文件，本节点各 rank 共用该文件描述符；剩余预算均分给各 rank 作独立回退与验证。最后一个读取进程退出后系统回收已取消目录链接的文件。 |
| `quantile_bounds` | 从训练回合的六个笛卡尔分量估计分位数。默认 0.01 和 0.99 对应归一化值 −1 和 +1。夹爪采用独立的二值约定。 |
| `seed` | 训练参数初始化与随机取样的种子，例如 17。 |
| `steps`、`accumulation_steps` | 分别表示优化器更新次数和每张 GPU 的梯度累积步数。完整运行处理的训练样本总数为 `steps × accumulation_steps × world_size`，其中 `world_size` 为参与训练的 GPU 数。更新 12 次、每卡累积 2 步时，单卡共处理 24 条样本，双卡共处理 48 条。 |
| `learning_rate`、`max_grad_norm` | AdamW 学习率和全局梯度裁剪阈值，例如 0.0002 和 1。曲线显示裁剪前的范数。 |
| `lora_rank`、`lora_alpha`、`lora_dropout`、`lora_targets` | 默认秩 8、缩放 16、失活率 0，作用于注意力的查询和值投影层。调整这些参数会改变训练显存需求。 |

场景读取器保留选中帧的动作标签，使用所有训练动作计算精确分位数。RGB 按需读取，每个读取进程最多保留一个已解压的临时文件，按偏移读取当前帧。常驻内存不缓存 RGB 图像。为每个进程留出一段完整 episode 的临时磁盘空间。切换 episode 时重新校验并解压归档。内存仍须计入当前帧的解码和转换、训练批量、精确分位数的动作数据，以及系统可回收的文件缓存。

## 数据和指标

原始 RGB 图像形状为 `[H,W,3]`，类型为 uint8。旋转 180 度后，模型预处理器将两路分别归一化的视图堆叠成 `[1,6,224,224]`。提示词、7 个动作词和结束符组成一个序列。计算损失时屏蔽提示词。动作向量 `[7]` 包含三维位置、三维轴角和二值夹爪命令。LIBERO 的原生夹爪值 −1 表示张开，对应模型训练目标 1。前六维为控制器归一化命令，控制器内部再换算到米和弧度。

- `dataset.json` 记录源数据摘要、完整回合和采样帧号。`profile.json` 和 `normalization.json` 保存实际配置与归一化统计。
- `metrics.jsonl` 逐步记录交叉熵、给定正确历史动作词时的准确率、归一化动作平均绝对误差、有效动作词比例、学习率、梯度范数、处理吞吐量和 CUDA 已分配显存峰值。交叉熵包含 7 个动作词及结束符，准确率只统计动作词。
- `predictions.jsonl` 保存基础模型与适配器在相同留出帧上的逐条贪心预测。`report.json` 提供各任务的归一化误差、7 个原生维度误差、夹爪准确率和推理耗时。无效输出计入动作词准确率和有效样本覆盖率。连续误差仅在成功解码的样本上计算。耗时含单张图像预处理和自回归解码。
- `checkpoint/adapter_model.safetensors` 保存适配器参数，同目录保存结构及归一化配置。训练器重新加载保存的适配器后再进行评测，并复核示范数据摘要。小规模留出集用于检查训练与评测链路。任务是否完成，要结合闭环模拟器的 benchmark 记录。

[English guide](openvla-finetune.en.md)
