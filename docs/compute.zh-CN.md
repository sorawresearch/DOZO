# 监控算力与添加机器

**Compute** 页面显示运行 DOZO 工作的所有机器：承载本网关的 Simulation Computer、GPU 服务器和工作站、云 GPU 实例以及 Jetson 计算机。每块 GPU 显示占用它的作业或进程、显存、利用率、温度和功耗。**Queue** 列出正在运行或等待的训练、VLA 运行、研究运行和仿真，以及各自使用的机器。**Usage** 统计每个工作区在每台机器上占用的 GPU 小时。**Placement rules** 集中显示夜间时段和每台机器的规则。下文使用 DOZO 的英文导航名称。

## 查看机器

1. 打开 [Compute](/workbench/#compute)。顶部五个数字分别是忙碌的 GPU、已用显存、运行中和等待中的作业，以及仍在上报的机器。 检测到 GPU 进程或利用率大于零时计为活跃。仅凭显存分配无法判断 GPU 是否可用。
2. 每台机器的卡片上列出各块 GPU。有多台机器时，展开 **Compare GPUs** 可集中查看所有已上报的 GPU。标签显示占用它的 DOZO 作业（例如研究运行）；在 DOZO 之外启动的工作显示进程名。进度条表示已用的独立显存；Jetson 与 CPU 共用内存，会注明。
3. 机器卡片按可用宽度自动换行。点击卡片可查看历史。首次采样前显示 **Awaiting first report**，与上报超时区分。收到数据后卡片顶部标示最近上报时间，悬停可查看具体时间。页面可见时每两秒更新 GPU、CPU、内存和磁盘读数。CPU 是全部硬件线程的占用比例，因此空闲的多核机器会低于 1%；低于 10% 的数值保留一位小数。60 秒未上报的机器显示 **Not answering**，并保留最后一次的数值。已注册的机器停止响应或恢复响应时，平台管理员会收到[通知](handbook/workspace.zh-CN.md#查看通知)。
4. 点击机器可查看 GPU 利用率、显存、温度和 CPU，以及 GPU 上的进程。**Live** 画出最近五分钟的每一次上报，页面可见时按上报间隔重新读取。**Last day** 每分钟一个点。CPU 曲线的刻度随所显示的最高读数从 5% 增大到 100%。进程只上报模块名或脚本名，不上报完整命令行。 将鼠标移到曲线上可查看采样值，单击固定读数，按 Esc 取消固定。
5. **Hardware** 列出主机名、系统、CPU、内存、GPU、驱动和 CUDA，并在 **Network** 下列出每个网络接口的地址和 MAC 地址。地址用于区分机器；它们会随 DHCP 和 Tailscale 等 VPN 变化，因此 DOZO 只用机器加入时获得的 **Machine ID** 标识机器。agent 在启动时上报硬件信息，之后每十分钟再上报一次；Simulation Computer 每分钟读取一次自己的信息。网络接口通过 iproute2 的 `ip` 命令读取；没有该命令的机器不上报接口。 如果机器只分配给特定工作区，只有管理员和当前使用这些工作区的成员能查看其网络信息。只有管理员可以查看内置研究网关的网络接口。此限制不影响作业调度。

历史数据保存在网关内存中，网关重启后曲线重新开始。

## 查看队列

如果网关无法列出 Studies 的运行记录，**Compute** 和首页的 **Running work** 仍会显示其他队列。存储恢复前，作业计数和时间线不包含研究作业。点击 **Compute** 中的 **Retry** 可立即刷新。分配新作业前仍需确认全部执行槽的占用情况。

**Queue** 画出每台机器最近 12 小时：色块是 DOZO 作业，阴影线是 GPU 平均利用率。作业列表显示每个作业需要的资源（GPU 或仅 CPU）、运行的机器和 GPU、状态与排队位置以及时间。选中作业可查看进度和它的进程占用的显存。取消或重试请在作业自己的页面进行，那里有它的规则：**Open study run** 或 **Open training run**。

各个队列保留各自的规则。Isaac Sim 预览和封存试验会独占 Simulation Computer 的 GPU。每个研究在每个工作区同时只有一个运行；仅用 CPU 的研究在隐藏 GPU 的情况下与 GPU 工作并行。其他工作区的作业只显示类型、状态和机器，不显示名称和负责人。

研究运行可以放到已注册的机器上，见[在已注册的机器上运行研究](#在已注册的机器上运行研究)。训练和仿真仍在 Simulation Computer 上运行。你在云 GPU 或工作站上自行启动的作业（例如批量作业）会以进程名显示。

## 添加机器

平台管理员统一从 **Add a machine** 添加机器。**Machine label and limits** 中的标签描述硬件类别。修改标签不改变所选工作类型或访问权限。这里还可设置并发作业上限和每块 GPU 的显存预留量。

1. 输入机器名称，选择 **Work** 中的工作类型。默认选中 **Training** 和 **Batch**。若首先选择 **Edge inference**，它会替换这两个默认选项。添加第一台边缘机器时，系统可用已配置的工作站名称预填，加入前请核对。选择 **Studies** 后，系统可按工作区和容量规则分配研究运行。其余类型用于说明用途，需要手动启动。
2. 点击 **Create join command**，在新机器上运行这条命令。它从网关下载 agent，并用一次性加入码加入；加入码 15 分钟后失效。网关使用自己的证书颁发机构（CA）时，命令共四行：先获取 CA 并打印其 SHA-256 指纹，再信任该 CA 下载 agent 并加入。请把打印出的指纹与对话框中的指纹核对，不一致时停止。agent 把机器密钥保存在 `~/.config/dozo-agent/key.json`，权限为 600。
3. 匹配的机器开始上报后，请核对界面显示的机器 ID 与 agent 终端输出是否相同。请让 agent 持续运行，例如作为 systemd 服务：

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

## 重命名、暂停或移除机器

在机器页面点击 **Rename** 可修改在 Compute、Queue 和 Usage 中显示的名称。机器 ID 不变，因此密钥、规则和已记录的用量都会保留。名称按你打开时的版本保存；如果其他管理员先修改了这台机器，保存会被拒绝（HTTP 409），页面随后显示当前的名称和版本。

点击 **Stop taking new jobs** 将其标记为暂停，正在运行的工作不会停止。点击 **Remove** 再点击 **Confirm removal** 会删除机器及其密钥；agent 下次上报时收到 HTTP 401 并退出。Simulation Computer 由部署管理，不能在这里移除。

**What this machine is for** 列出工作类型、工作区、同时运行的作业数、每块 GPU 预留的显存和可用时间。管理员可在机器页面修改；每台机器的 **Keep free per GPU** 和 **Availability** 也可在 **Placement rules** 中统一修改。研究运行的分配会应用全部规则。**Keep free per GPU** 会先从每块 GPU 的可用显存中扣除，再判断 GPU 研究能否放上去。**Nights and weekends** 只在夜间时段（默认网关时间 20:00–08:00）和周末接收新运行。**Only when chosen by name** 的机器不参与 **Any free machine**。标有 **placed** 的工作类型由 DOZO 分配，其余只记录机器用途。

Compute 页顶部的 **Hold new jobs** 会让所有已注册机器停止接收新的研究运行，直到点击 **Release new jobs**。已分配的运行继续进行，研究仍可在 Simulation Computer 上运行。

机器页面的 **Health** 检查机器是否在上报、agent 能否运行研究（0.2.0 及以上版本）、使用的 Python 版本，以及第一块磁盘是否至少有 10% 可用空间。显示 **Not answering** 的机器会给出重新启动 agent 的命令；agent 保留了密钥，无需新的加入码。

## 查看 GPU 用量

**Usage** 统计 GPU 小时：DOZO 运行占用 GPU 的时长乘以它申请的 GPU 数。可选 **7 days**、**14 days** 或 **30 days**；窗口从网关时间的午夜开始，到当前为止。

1. **GPU-hours allocated per day by workspace** 按工作区堆叠每天的小时数，周末带底色。跨越午夜的运行分别计入两天。
2. **Measured GPU use while held** 是被占用 GPU 在采样分钟内的平均利用率，来自机器的分钟级历史。运行未报告 GPU 编号时，取所在机器上最忙的 GPU。**Held but idle** 统计利用率低于 5% 的占用时长。网关停止期间没有采样，只计入占用时长。
   每个已结束的采样分钟按与运行时间的实际交集计入，多卡运行分别使用各已分配 GPU 的实测值。缺测保留为未知。旧版整分钟累计值单独留档，有原始遥测的区间才参与利用率计算。
3. **By workspace and machine** 按工作区和机器拆分小时数。**No workspace** 是没有工作区的工作，例如尚未分配归属的历史作业。
4. **Export CSV** 下载每天、每个工作区、每台机器一行的数据：`date`、`workspace`、`machine`、`machine_name`、`gpu_hours`。

成员只能看到当前工作区的用量，平台管理员可以看到所有工作区。网关每分钟按运行的起止时间记账，打开 **Usage** 即可读取最近一次结算。数值队列按每次工作器认领到释放或完成的实际区间结算，覆盖两次采样之间结束的作业及重试。缺少起点的运行从首次观察到运行状态时起算。在 DOZO 之外启动的 GPU 工作和仅用 CPU 的运行不计入。账本保存在 `var/dozo/compute/registry.sqlite3`，保留 `usage_retention_days` 天，网关重启后仍在。

## 修改分配规则

**Placement rules** 集中显示夜间时段、DOZO 调度的工作类型、上报参数以及所有机器的规则表。成员只能查看。

1. 平台管理员可以选择夜间时段的 **Starts** 和 **Ends**，以及 **Weekends** 是 **All day** 开放还是只在夜间开放。周网格显示开放的小时，旁边的标签显示网关当前时间以及是否在时段内。
2. **Scheduled by DOZO** 开启或关闭在已注册机器上分配研究。关闭后，所有已注册机器都显示 **Studies are not scheduled on registered machines.**，研究在 Simulation Computer 上运行。其他类型由人工启动。
3. 在 **What each machine is for** 中修改已注册机器的 **Keep free per GPU** 和 **Availability**。**Largest run now** 按机器最新上报、扣除预留显存后，显示它现在能接收的最大 GPU 运行；表格下方的一行给出所编辑机器的计算过程。
4. 点击 **Save rules**。全局规则和各台机器分别保留首次编辑时的版本。刷新只会更新未编辑的行。若另一位管理员修改了你正在编辑的规则，页面会提示冲突，或保存时返回 HTTP 409。请先核对哪些项已保存，再用 **Discard** 重新加载其余项后编辑。带着草稿离开时需要确认。

夜间时段和调度类型写入 `configs/project/compute.local.json`。该文件只记录与 `compute.json` 的差异，发布新版本时保留。改回配置文件中的值会删除该文件。修改对下一次分配生效，无需重启。

## 在已注册的机器上运行研究

网关将链接到样例目录的 JSON 文件按配置路径打包到远程代码包中。`workbench.overrides.json` 等本地覆盖配置保留在网关。

1. 在 **What this machine is for** 中为机器勾选 **Studies**，并设置可以使用它的工作区。
2. 用装有方案所需依赖的解释器运行 agent，例如 `python3 dozo-agent.py --server https://lab.example --python /opt/venv/bin/python`。默认使用运行 agent 的解释器。
3. 在 [Studies](/workbench/#studies) 中，**Run on** 提供 Simulation Computer、**Any free machine**（能接收该运行且最空闲的机器）以及每台已注册机器。不能接收该运行的机器会被禁用并注明原因：未上报、暂停接收新作业、未设置用于研究、不对该工作区开放、GPU 研究但机器没有 GPU、agent 版本过旧，或同时运行的作业数已满。

agent 只运行 DOZO 研究注册表中的阶段。它下载网关指定的代码包（`dozo` 包、方案所在的包和 `configs/`，仅含 Python 与 JSON 文件）并校验 SHA-256，下载每个父运行的已固定文件并按摘要校验，然后以 `python -m <module> --phase … --out … --request …` 启动方案。`CUDA_VISIBLE_DEVICES` 设为可用显存最多的 GPU，CPU 研究则设为空。agent 每两秒发送一次日志和 `progress.json`。方案退出后，它上传写出的每个文件及其 SHA-256，网关再按本地运行的方式校验报告并固定文件。agent 默认在 `~/.cache/dozo-agent` 保存代码与运行目录。

0.3 版 agent 在 `--work/runs/<run-id>/delivery.json` 保存交付记录，包括文件摘要、大小、已确认文件和日志字节偏移。断线重连或 agent 重启后，使用相同网关和机器凭据补传结果。核验最终回执后，agent 先原子重命名结果目录，再删除文件。清理途中退出时，下次轮询会继续回收余下的文件。回执冲突、密钥被撤销或网关已关闭该运行时，交付记录标为 `blocked`，原文件保留供操作员检查。`blocked` 运行不计入 `--outbox-bytes`。检查完毕后删除 `--work/runs/<run-id>` 即可回收磁盘。先升级网关，再安装 0.3 agent。已有 0.2 agent 继续使用旧协议。

每次远程运行最多向网关回传 64 MiB 日志。使用 0.3.1 版 agent 和支持保留日志末尾的网关时，超限日志的下载文件由开头片段直接拼接末尾 `limits.log_tail_bytes` 字节组成（默认 16 KiB，最多 32 MiB）。**Log** 显示原始大小和两个片段的长度。旧网关只接收开头片段。未记录原始大小的历史日志无法确认完整性。

0.3.1 版 agent 在清理交付目录前把超限日志原件保留在 `<work>/retained-logs/<run-id>.log`。此私有目录使用硬链接，需与 `<work>/runs` 位于同一文件系统。文件不会自动过期，归档后可手动删除以释放空间。保留的日志占用磁盘空间，不计入待交付字节数。

从 0.3.3 版起，如果方案结束时仍有子进程打开日志，agent 会固定本次交付和重试使用的网关副本。此后写入的内容保留在 `<work>/retained-logs/` 下的原件中，即使日志没有超限也会保留。

从 0.3.2 版起，归档失败时 agent 仍会向网关交付结果。收到回执后，工作机会保留 `<work>/runs/<run-id>/log.txt` 中的完整日志，并将归档错误写入 `delivery.json`。请先核对回执、备份日志，再删除该运行目录。

`--outbox-bytes` 控制接受新作业的本地积压字节阈值，默认为 10 GiB。例如 `--outbox-bytes 2147483648` 表示 2 GiB。开始新工作前，agent 还会检查最多 1 GiB 的可用空间。超过阈值时，已经生成的结果仍可继续交付。分配磁盘时应同时考虑运行中方案的文件和待交付结果。

对在线节点使用 **Cancel run**，agent 下次上报时会停止运行。0.3 节点断线后，运行显示为待对账，并保留其名额。操作员在离线时显式取消会释放名额，并记录远端执行状态尚未确认。agent 用本机单调时钟执行网关下发的剩余运行时长，机器时钟偏差不会缩短运行；若重启导致进程退出状态丢失，会记录中断并交付可恢复的文件。移除已注册的机器会关闭其活动预约。0.2 节点超过 `job_silence_s` 未上报时，运行仍以 `supervisor_lost` 结束。

### 本机的 GPU 预约

VLA 在申请设备前复制并校验选中的场景数据；发布作业前再次核对 GPU 编号、UUID 和配置。VLA 与数值训练按已选物理 UUID 预约，不同作业可使用互不重叠的卡。申请多张卡时要么一起取得，要么全部释放。仍使用旧整机 GPU 锁的工作进程继续互斥。训练界面的设备列表会显示已经预约、尚未出现在 GPU 遥测中的占用。

能获取 GPU UUID 时，Isaac 容器锁定该物理卡。MuJoCo 的 EGL 设备序号与 CUDA 序号可能不同，因此 EGL 模式仍占用整机。研究服务明确选择软件渲染（`MUJOCO_GL=osmesa` 并安装 OSMesa）时，预览及示范可纯 CPU 执行；需要推理的策略仍预约其 GPU。实体工位的推理会话在开始时选择已配置的 GPU，遇到占用时返回提示。

## 设置

`configs/project/compute.json` 保存上报间隔、机器多久未上报即显示 **Not answering**、加入码有效期、历史长度、机器数量、请求大小和进程数的上限、已分配的运行可以多久不上报、agent 可上传的最大文件，以及用量保留多久。夜间时段和调度类型可在 **Placement rules** 中修改。[配置参考](configuration.zh-CN.md#compute-settings)
