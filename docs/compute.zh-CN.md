# 监控算力与添加机器

**Compute** 页面显示运行 DOZO 工作的所有机器：承载本网关的 Simulation Computer、GPU 服务器和工作站、云 GPU 实例以及 Jetson 设备。每块 GPU 显示占用它的任务或进程、显存、利用率、温度和功耗。**Queue** 列出正在运行或等待的训练、VLA 运行、研究运行和仿真，以及各自使用的机器。下文使用 DOZO 的英文导航名称。

## 查看机器

1. 打开 [Compute](/workbench/#compute)。顶部五个数字分别是忙碌的 GPU、已用显存、运行中和等待中的任务，以及仍在上报的机器。
2. **Every GPU, now** 列出每台在线机器的每块 GPU。标签显示占用它的 DOZO 任务（例如研究运行）；在 DOZO 之外启动的工作显示进程名。进度条表示已用的独立显存；Jetson 与 CPU 共用内存，会注明。
3. 每张机器卡片显示 GPU、CPU、内存、第一块上报的磁盘和最后一次上报时间。60 秒未上报的机器显示 **Not answering**，并保留最后一次的数值。
4. 点击机器可查看最近一天的 GPU 利用率、显存、温度和 CPU（每分钟一个点），以及 GPU 上的进程。进程只上报模块名或脚本名，不上报完整命令行。

历史数据保存在网关内存中，网关重启后曲线重新开始。

## 查看队列

**Queue** 画出每台机器最近 12 小时：色块是 DOZO 任务，阴影线是 GPU 平均利用率。任务列表显示每个任务需要的资源（GPU 或仅 CPU）、运行的机器和 GPU、状态与排队位置以及时间。选中任务可查看进度和它的进程占用的显存。取消或重试请在任务自己的页面进行，那里有它的规则：**Open study run** 或 **Open training run**。

各个队列保留各自的规则。Isaac Sim 预览和封存试验会独占 Simulation Computer 的 GPU。每个研究在每个工作区同时只有一个运行；仅用 CPU 的研究在隐藏 GPU 的情况下与 GPU 任务并行。其他工作区的任务只显示类型、状态和机器，不显示名称和负责人。

研究运行可以放到已注册的机器上，见[在已注册的机器上运行研究](#在已注册的机器上运行研究)。训练和仿真仍在 Simulation Computer 上运行。你在云 GPU 或工作站上自行启动的任务（例如批量任务）会以进程名显示。

## 添加机器

平台管理员可以添加机器。

1. 点击 **Add a machine**，填写名称，选择 **GPU server or workstation**、**Cloud GPU pod** 或 **Jetson or edge device**，并选择它用于哪些工作。DOZO 会把 **Studies** 分配到已注册机器；其他工作类型只做规划记录，需要你自行启动。边缘设备只用于监控和边缘推理，不会接到训练任务。
2. 点击 **Create join command**，在新机器上运行这条命令。它从网关下载 agent，并用一次性加入码加入；加入码 15 分钟后失效。网关使用自己的证书颁发机构（CA）时，命令共四行：先获取 CA 并打印其 SHA-256 指纹，再信任该 CA 下载 agent 并加入。请把打印出的指纹与对话框中的指纹核对，不一致时停止。agent 把机器密钥保存在 `~/.config/dozo-agent/key.json`，权限为 600。
3. 第一次上报到达后，对话框显示 **joined**。请让 agent 持续运行，例如作为 systemd 服务：

```ini
[Unit]
Description=DOZO compute agent
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 /opt/dozo/dozo-agent.py --server https://lab.example
Restart=always
User=dozo

[Install]
WantedBy=multi-user.target
```

agent 只依赖 Python 标准库。GPU 机器读取 `nvidia-smi`，Jetson 读取 `tegrastats`。它只发起对外请求，不执行收到的任何命令：它唯一会启动的工作是放到本机的已注册研究阶段，见下文。加 `--no-jobs` 启动则只上报监控数据。网关只接受通过 HTTPS 或本机回环地址发来的机器上报。无法直接访问网关的云 GPU 实例可以从 Simulation Computer 建立 SSH 隧道，例如 `ssh -R 9101:127.0.0.1:8080 pod`，然后用 `--server http://127.0.0.1:9101` 运行 agent。网关使用实验室证书时加 `--ca <file>`；需要上报的每块磁盘各加一个 `--disk <path>`。

## 暂停或移除机器

在机器页面点击 **Stop taking new jobs** 将其标记为暂停，正在运行的工作不会停止。点击 **Remove** 再点击 **Confirm removal** 会删除机器及其密钥；agent 下次上报时收到 HTTP 401 并退出。Simulation Computer 由部署管理，不能在这里移除。

**What this machine is for** 列出工作类型、工作区、同时运行的任务数、每块 GPU 预留的显存和可用时间。管理员可在机器页面修改。研究运行的分配会应用全部规则。**每块 GPU 预留的显存**会先从每块 GPU 的可用显存中扣除，再判断 GPU 研究能否放上去。**Nights and weekends** 只在夜间时段（默认网关时间 20:00–08:00）和周末接收新运行。**Only when chosen by name** 的机器不参与 **Any free machine**。标有 **placed** 的工作类型由 DOZO 分配，其余只记录机器用途。

Compute 页顶部的 **Hold new jobs** 会让所有已注册机器停止接收新的研究运行，直到点击 **Release new jobs**。已分配的运行继续进行，研究仍可在 Simulation Computer 上运行。

机器页面的 **Health** 检查机器是否在上报、agent 能否运行研究（0.2.0 及以上版本）、使用的 Python 版本，以及第一块磁盘是否至少有 10% 可用空间。显示 **Not answering** 的机器会给出重新启动 agent 的命令；agent 保留了密钥，无需新的加入码。

## 在已注册的机器上运行研究

1. 在 **What this machine is for** 中为机器勾选 **Studies**，并设置可以使用它的工作区。
2. 用装有方案所需依赖的解释器运行 agent，例如 `python3 dozo-agent.py --server https://lab.example --python /opt/venv/bin/python`。默认使用运行 agent 的解释器。
3. 在 [Studies](/workbench/#studies) 中，**Run on** 提供 Simulation Computer、**Any free machine**（能接收该运行且最空闲的机器）以及每台已注册机器。不能接收该运行的机器会被禁用并注明原因：未上报、暂停接收新任务、未设置用于研究、不对该工作区开放、GPU 研究但机器没有 GPU、agent 版本过旧，或同时运行的任务数已满。

agent 只运行 DOZO 研究注册表中的阶段。它下载网关指定的代码包（`dozo` 包、方案所在的包和 `configs/`，仅含 Python 与 JSON 文件）并校验 SHA-256，下载每个父运行的已固定文件并按摘要校验，然后以 `python -m <module> --phase … --out … --request …` 启动方案。`CUDA_VISIBLE_DEVICES` 设为可用显存最多的 GPU，CPU 研究则设为空。agent 每两秒发送一次日志和 `progress.json`。方案退出后，它上传写出的每个文件及其 SHA-256，网关再按本地运行的方式校验报告并固定文件。工作目录位于 `~/.cache/dozo-agent`，每次运行结束后删除。

**Cancel run** 在 agent 下一次上报时送达，agent 随即停止方案的进程组。机器超过 `job_silence_s` 秒未上报时，运行以 `supervisor_lost` 结束；仍在等待机器的运行在达到研究的总时长上限时结束。移除机器后，它上面的运行会在下一次上报时停止。

## 设置

`configs/project/compute.json` 保存上报间隔、机器多久未上报即显示 **Not answering**、加入码有效期、历史长度、机器数量、请求大小和进程数的上限、已分配的运行可以多久不上报，以及 agent 可上传的最大文件。[配置参考](configuration.zh-CN.md#compute-settings)
