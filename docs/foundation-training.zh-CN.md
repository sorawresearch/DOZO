# 在 DOZO 中训练官方机器人基础模型

进入 **Training → Foundation models**。先选 **Pre-training** 或 **Fine-tuning**，再选模型和当前工作区的数据集。页面给出官方代码、初始权重、数据格式、硬件说明和准备状态。在 **Training parameters** 中可以为本次作业修改步数、批大小和保存间隔。网页会按数据版本、选卡和显存重新检查，有编辑权限的账户可以提交。运行详情提供原生训练日志、停止按钮和训练成功后的原格式检查点。

| 模型 | 已公开并接入的训练阶段 | 实际调用的实现与权重 |
| --- | --- | --- |
| MolmoAct 2 | 预训练、微调 | 动作预训练从 Molmo2-ER 初始化；下游微调从 MolmoAct2 初始化。动作分词器与输入处理器随阶段切换。[Ai2 官方实验代码](https://github.com/allenai/molmoact2/tree/6070080a20321b4f498ab30f28e1d09ac465edb7/experiments) · [预训练起点](https://huggingface.co/allenai/Molmo2-ER) · [微调起点](https://huggingface.co/allenai/MolmoAct2) |
| Xiaomi-Robotics-1 | 微调 | 官方发布了 XR1 后训练代码。接入使用 5B 权重和独立固定版本的视觉、文本处理器。数据需要原生 XR1 标注、同步视频和对应的动作统计量。[小米代码](https://github.com/XiaomiRobotics/Xiaomi-Robotics-1/tree/0dd7aef8dc87296246aae812a1f59ccb708e5546/xr1) · [官方 5B 权重](https://huggingface.co/XiaomiRobotics/Xiaomi-Robotics-1-5B) |
| π0.5 | 微调 | 使用 Physical Intelligence 发布的 JAX/Orbax 权重，每个文件固定到 Google Cloud Storage 的对象版本。输入按所选机器人的观测、动作与归一化协议组织。[openpi 代码和权重表](https://github.com/Physical-Intelligence/openpi/tree/215abfb217dbac7d5f1273282331b9b1866c0479) · [官方基础权重](https://console.cloud.google.com/storage/browser/openpi-assets/checkpoints/pi05_base) |
| WALL-OSS-1.0 | 目录中标注待发布 | 截至 2026 年 11 月 25 日，发布方已介绍完整型号，并单独公开 RoboDojo Lite 权重。目前尚未核实完整型号的官方公开权重和匹配的训练代码。页面单列 Lite 的正式名称与来源。[官方发布公告](https://x2robot.com/blogs/wall-oss-1-en/) · [发布方模型库](https://huggingface.co/x-square-robot) |

### 在网页上登记数据集

工作区编辑者无需登录主机即可登记已下载的数据集。

1. 在 **Integrations → Hugging Face imports** 选择 **Dataset** 导入数据集仓库，等待状态变为 **Ready**。
2. 打开 **Training → Foundation models**，选好阶段和模型，点击 **Register a dataset**。
3. 选择该导入。如果数据位于仓库的子目录中，在 **Folder inside the import** 填写该路径，例如 `lerobot/libero`。
4. 保留或修改建议的 **Dataset ID** 和 **Label**，再编辑 **Training settings (JSON)**。**What each setting means** 逐项说明每个参数。
5. 点击 **Register dataset**。服务器会对照 Hugging Face 导入清单，逐一核对所选目录和子目录中每个文件的相对路径、字节数和 SHA-256。文件缺失、多出或内容变化都会阻止登记。请重新导入原先固定的提交来修复快照。文件一致后，训练适配器会检查模型要求的数据格式和参数。服务器保存数据集摘要和参数，并在表单中选中新数据集。

数据集 ID 的含义保持不变。用相同数据和参数再次登记同一 ID 不会产生变化；数据或参数改变时需要新 ID。导入中有已登记的数据集时不能删除该导入。**Datasets** 页面由运行记录生成的数据集用于平台内的策略训练，不用于这些基础模型。

### 准备主机和数据

下面以小米的公开示范为例。先在研究主机上以研究环境的 Python 检查来源，按该模型配置里的环境安装说明准备独立运行环境，再登记数据。训练页面只向当前工作区展示已登记的原生数据集。

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.training.publisher list
.venv/bin/python -m dozo.robot_learning.training.publisher prepare xiaomi-robotics-1 --stage finetune
.venv/bin/python -m dozo.robot_learning.training.publisher runtime xiaomi-robotics-1
.venv/bin/python -m dozo.robot_learning.training.publisher --root /opt/dozo/current bind xiaomi-robotics-1 \
  --stage finetune --workspace legacy --id xr1-posttrain-demo \
  --label 'Xiaomi official post-training demo' \
  --dataset /opt/dozo/foundation/datasets/xr1-posttrain-demo
.venv/bin/python -m dozo.robot_learning.training.publisher --root /opt/dozo/current status xiaomi-robotics-1 \
  --stage finetune --workspace legacy --dataset xr1-posttrain-demo
```

`prepare` 获取指定 Git 提交和已固定版本的原始权重。加 `--source-only` 仅准备算法代码。每个模型配置中的 `runtime_setup` 说明独立运行环境的安装方式。`runtime` 在该解释器内导入所需模块，通过后写入校验记录。准备 π0.5 时，执行准备命令的解释器需要安装 `google-crc32c`，用于校验分块构成的 Google Cloud 对象。训练前会重新核对本地 SHA-256 摘要。通过 `--settings /path/to/recipe.json` 可以登记该模型的训练参数。数据或参数发生变化时需要使用新 ID，留出评测应使用独立轨迹。

| 配置或位置 | 用途 |
| --- | --- |
| research/foundation-runtime.json | 全局配置指定模型存储目录，默认 /opt/dozo/foundation，并发下载文件数默认 3。工作区自己的原始数据应独立备份。 |
| sources 和 environments | 分别按模型 ID 和代码提交保存源码和环境。不同的模型可以使用不同的 Torch、JAX 和 CUDA 扩展版本。 |
| weights 和数据登记 | 权重按模型、权重名和发布版本保存。数据登记保存在研究安装目录的 var/dozo/foundation/bindings 下，记录所属工作区、模型、训练阶段、绝对路径、参数以及由文件名和文件内容计算的摘要。 |
| 训练参数 | 模型配置提供输入格式、硬件说明、预期产物和示例参数。提交时选择物理 GPU 和最长运行时间。相机顺序、动作维度、物理单位和归一化方式需按该模型定义。 |
| 训练产物 | 运行记录保存配置版本、代码和权重版本、数据摘要、分配的 GPU 及终止原因。训练器成功退出且产生指定权重文件后，系统封存原生格式的检查点，并保留日志。 |

各模型的依赖、精确版本和参数在登记文件中。[小米](../configs/research/foundation/xiaomi-robotics-1.json) · [MolmoAct 2](../configs/research/foundation/molmoact2.json) · [π0.5](../configs/research/foundation/pi05.json) · [WALL 发布状态](../configs/research/foundation/wall-oss-1.json)

### 重建各模型的训练环境

在研究主机的研究程序目录中执行以下命令，安装器会使用网页目录登记的同一模型 ID 和 Git 提交。现有管理员在网页选择 **Existing lab resources** 时，对应工作区 ID 是 `legacy`。团队数据可绑定到各自的工作区。

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.training.publisher prepare pi05 --source-only
.venv/bin/python -m dozo.robot_learning.training.publisher.setup.native_linux pi05 --uv ~/.local/bin/uv
.venv/bin/python -m dozo.robot_learning.training.publisher runtime pi05
.venv/bin/python -m dozo.robot_learning.training.publisher prepare molmoact2 --source-only
.venv/bin/python -m dozo.robot_learning.training.publisher.setup.native_linux molmoact2 --uv ~/.local/bin/uv
.venv/bin/python -m dozo.robot_learning.training.publisher runtime molmoact2
.venv/bin/python -m dozo.robot_learning.training.publisher prepare xiaomi-robotics-1 --source-only
bash dozo/robot_learning/training/publisher/setup/xiaomi_robotics_1.sh
```

执行 `prepare MODEL --stage STAGE` 会下载并核对指定阶段的权重。XR1 使用小米权重和 Qwen 处理器，MolmoAct 2 的两个阶段各有初始权重，π0.5 的 Google Cloud 文件清单包括分词器。文件校验失败时，准备命令会报告对应文件，训练入口会显示缺失条件。

研究主机使用独立的准备环境来校验文件内容。以下命令可以重建这个环境。

```sh
cd /opt/dozo/current/runtime
prep=/opt/dozo/foundation/tools/prepare
~/.local/bin/uv venv --allow-existing --python .venv/bin/python "$prep"
~/.local/bin/uv pip install --python "$prep/bin/python" 'numpy==2.5.5' 'google-crc32c==1.7.1'
"$prep/bin/python" -m dozo.robot_learning.training.publisher prepare pi05 --stage finetune
```

### 绑定数据与设置训练参数

π0.5 接受 LeRobot v2.0 或 v2.1 格式的 LIBERO 轨迹。每帧包含两路 RGB、8 维 float32 状态和 7 维 float32 动作。原生加载器会取连续 10 步的动作窗口。用 2 次更新检查训练链路时，可以把以下内容保存为 `settings.json`，登记数据时传入 `--settings settings.json`。

```json
{"tuning":"lora","steps":2,"batch_size":1,"save_interval":1,"seed":42,"memory_fraction":0.95}
```

网页的 **Steps** 控制优化器更新次数，**Batch size** 控制全局批大小，**Save interval** 控制检查点保存频率。**Seed** 控制初始化与数据顺序，**Memory fraction** 指定 JAX 可用显存比例。**Tuning** 可选 LoRA 或全参数微调，切换后显存要求随之更新。服务器把实际生效的参数固定到这次运行，后续运行仍使用登记的默认值。训练轨迹上的损失用于观察优化过程，泛化能力需要单独用留出的轨迹和任务验证。

Ai2 复现完整发布过程时，另有一个从中间检查点 MolmoAct2-Pretrain 开始的后训练阶段。DOZO 的微调入口使用最终发布的 MolmoAct2 权重。[官方中间检查点](https://huggingface.co/allenai/MolmoAct2-Pretrain)

MolmoAct 2 的 `microbatch` 是每块卡单次计算的样本数。全局批大小必须是“卡数 × microbatch”的整数倍，即 `batch_size % (gpu_count * microbatch) == 0`。自定义 LeRobot v3 数据需要填写 `repo_id`（例如 `lab/arm-a`）、按顺序排列的 `camera_keys`、`state_key`、`action_key`、动作窗口 `horizon`、机器人的 `setup_type` 与动作约定 `control_mode`。这些字段决定一条记录的物理含义，变化时应登记新版本。复现官方预训练配方时设置 `mixture=pre_post_train` 并准备其全部组成数据集。 从 Hugging Face 导入单个仓库时，选择包含 `meta/info.json` 的目录即可。原有的 `<repo_id>/meta/info.json` 集合布局仍然可用。训练器会在任务目录中把单个快照映射到仓库 ID。

XR1 的 `batch_size` 是**每块卡**的样本数，`max_steps` 是优化器更新次数，`save_interval` 可以取 1 到 `max_steps`。可选的 `statistics` 指向数据集内的文件，例如 `normalize.json`。均值和标准差的 shape 为 [30,60]，两个分位数的 shape 为 [1,60]。按该官方配方，仅一部分参数的两组 Adam 动量已经超过单张 24 GiB RTX 3090 的显存。 注册前会逐一检查 `json/` 下的所有标注。若检查失败，数据集 ID 仍可用。请修复报错的标注，重新导入快照后再试。

## 选择训练运行环境并验收恢复能力

目前 DOZO 的 VLA 队列调用登记的原生 Python 解释器，按 GPU 租约分配可见设备。Isaac 已有容器启动器。对于可复现的训练，建议把驱动、调度和实验数据库放在 Linux 主机上，将每种方法的 PyTorch、CUDA 用户态库和依赖做成固定版本镜像。成熟的现场环境和交互调试可以继续使用原生虚拟环境。要让网页作业进入容器，执行器需要接上同一套作业 ID、显卡租约、取消、日志和检查点协议。

- 随实验记录镜像摘要、代码提交、框架和 CUDA 版本、数据集版本及随机种子。核对宿主机驱动兼容性，并用真实优化器更新验证环境。[CUDA 驱动兼容性](https://docs.nvidia.com/deploy/cuda-compatibility/latest/why-cuda-compatibility.html)
- 按调度器分配的 UUID 开放显卡。只分配一张卡时，作业内部通常使用 `cuda:0`；其他进程仍可能占用同一张卡的显存。24 GiB 单卡应根据模型和实际输入选择精度、批量、梯度累积或适配器微调，记录代表性批次的峰值分配和预留显存。
- 数据集和基础权重只读挂载，给作业的数字用户 ID 授予实验目录的写权限。镜像里的 Python 路径要匹配，数据加载器需要足够的共享内存。将日志、退出状态、显卡曲线和检查点归入同一个运行 ID。网页进程无需访问宿主机的 Docker 套接字。[Docker 持久存储](https://docs.docker.com/engine/storage/volumes/)
- 多卡时一次取得全部所需显卡的租约，每张分配的卡运行一个训练进程，并在实际硬件上测试 NCCL 通信、共享内存、全局批量和保存检查点的进程归属。[PyTorch 分布式启动器](https://docs.pytorch.org/docs/stable/elastic/run.html) · [NCCL 排错](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting.html)

### 单卡验收

自带的 PyTorch 检查使用形状为 `[64, 14]` 的合成观测和 `[64, 7]` 的动作。第 8 步保存模型与 AdamW 状态；换一个进程恢复，第 16 步的权重和损失须与连续训练精确一致。不同运行环境各用一个新的结果目录。在源码根目录执行：

```bash
: "${DOZO_GPU_UUID:?set the allocated GPU UUID}"
: "${DOZO_TRAIN_PYTHON:?set the native PyTorch interpreter}"
result=$(mktemp -d)
for phase in start resume; do
  CUDA_VISIBLE_DEVICES="$DOZO_GPU_UUID" "$DOZO_TRAIN_PYTHON" scripts/check_cuda_training.py "$phase" "$result/native"
done
```

容器方式需选择经过审核的 PyTorch 镜像摘要和镜像内解释器。以下示例假定镜像允许宿主机当前用户执行 Python；如果供应商镜像限制目录访问，可为作业补充镜像指定的用户组，并保留宿主用户对输出的写权限。

```bash
: "${DOZO_TRAIN_IMAGE:?set the approved image digest}"
: "${DOZO_IMAGE_PYTHON:?set the interpreter or Python launcher inside the image}"
for phase in start resume; do
  docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges \
    --gpus "device=$DOZO_GPU_UUID" --user "$(id -u):$(id -g)" --shm-size 256m \
    -e HOME=/tmp -e NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    -v "$PWD/scripts/check_cuda_training.py:/probe.py:ro" -v "$result:/result" \
    --entrypoint "$DOZO_IMAGE_PYTHON" "$DOZO_TRAIN_IMAGE" /probe.py "$phase" /result/container
done
```

在已安装的研究版本中，脚本位于 `deploy/check_cuda_training.py`。这个检查的显存数值只对应小型合成任务，真实模型质量、吞吐量和显存要用目标模型、批量和数据集另行评测。
