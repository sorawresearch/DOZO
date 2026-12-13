# DOZO 项目管理与工程审计

本手册说明两台主机分别保存哪些记录、如何发布和验证版本，以及怎样判断一次模型测试是否真实执行。 [English edition](project-operations.en.md) · [场景操作手册](scene-studio.zh-CN.md) · [打开工作台](/workbench/?studio=scene#simulation)

## 模块与数据归属

| 模块 | 职责与权威记录 |
| --- | --- |
| React 工作台，`workbench/src/` | Scene editor 编辑草稿、选择场景和模型 ID。公共菜单、播放器和通知在 `ui/`。保存的版本、模型兼容性、运行状态和评测分数均以研究服务返回值为准。窗口布局和通知开关属于本浏览器。 |
| 配置，`configs/` | `project/site.json` 管理主机角色、相机、轮询和通知。`simulation/scene-runtime.json` 管理场景物理、仿真相机和模型测试预算。研究配置与各方向的实验配方有各自的结构和版本摘要。Python 模块通过 `dozo/core/paths.py` 定位项目配置。[配置手册](configuration.zh-CN.md) |
| 场景库，`dozo/scenes/` | 场景文件指向不可变的布局版本和固定的资产版本。每次启动将场景、引擎、选中的机械臂、参数和检查点摘要保存在 `var/dozo/scenes/runs/<run-id>/`。图像和物理状态来自 `simulation/isaac/` 或 `simulation/mujoco/`。 |
| 数据与训练，`dozo/data/` 与 `dozo/training/` | `var/dozo/datasets/catalog.sqlite3` 管理数据集索引。`var/dozo/training/queue.sqlite3` 管理 CPU 训练队列，提交时保存增强配方或明确的空值。`var/dozo/vla/runs/<id>/` 保存 VLA 作业、模型和评测。数据版本、输入清单和检查点摘要串联这三类记录。 |
| 三条研究方向 | `dozo/robot_learning/policies/vla/` 实现 OpenVLA 微调与推理，`dozo/robot_learning/policies/agentic_robotics/` 管理调用工具的策略，`dozo/robot_learning/world_models/` 读取动作条件转移数据。共用场景运行时验证模型适配性，向所选仿真引擎请求图像和动作执行。 |
| HTTP 服务与 Jetson | 研究主机的 `web/` 提供研究 API，并保存仿真和训练状态。研究主机提供网页和登录，并向 Jetson 设备服务请求相机和机械臂观测。场景模型测试下发的关节指令只作用于研究主机的仿真模型。 |
| 安装与持久文件 | 两台主机的统一安装路径为 `/opt/dozo/current`。按角色部署项目源代码、网页、默认配置和手册。发布清单位于 `var/dozo/releases/`。下载的资产、模型缓存、采集录像、作业数据库和操作员配置独立保存。 |

## 追踪失败请求

在浏览器网络面板中复制响应头 `X-Request-ID`。网关为每个 HTTP 请求生成独立编号。执行 `journalctl -u dozo-sim-viewer -o cat --since "15 minutes ago" | grep -F 'REQUEST_ID'`，将占位符替换为该编号，即可找到带有相同 `request_id` 的记录。请求结束时记录路由类别、方法、HTTP 状态、结果和耗时（毫秒）。`wait_ms` 表示读取请求头之前和解析请求头所用的时间，`handler_ms` 表示解析完毕至确定响应状态的处理时间，`duration_ms` 还包括发送响应的时间。连接准入和 TLS 握手发生在分配请求编号之前。排查数值训练失败时，用任务编号查 `journalctl -u dozo-training`。

网关和训练服务将 JSON 事件逐行写到标准错误流，保留时间和限速由主机日志服务管理。异常记录包含异常类型和最多八个模块、函数及行号。日志消息中不得写入凭据、提示词、查询参数、私有路径或异常原文。账户审计和实验记录分别保留。远程研究日志的大小限制和原件位置见[算力说明](compute.zh-CN.md)。

## 构建、测试和发布

报告问题时请注明请求 ID、时间、工作区和相关的运行标识。响应状态码无法确认客户端已接收全部内容。请查看 outcome 字段，确认是否发生断连或超时。


从要发布的源码目录执行以下一条命令。需要在终端输入 sudo 密码时，追加 `--sudo-interactive`。系统会构建并封装工作台和手册，打包科研助手进程，安装运行依赖，创建并恢复核验备份，比对受保护状态，再切换服务并校验线上 HTTPS 页面。环境要求、回执字段和重试方法见[全新安装与验收](agent-deployment.zh-CN.md)。

```bash
python3 scripts/deploy_project.py simulation --deploy
```

部署前检查目标主机可使用 `--preflight`。手动暂存和恢复流程见下文。在开发检出目录中运行 `make test` 和 `make check`，执行离线测试和仓库检查。

全新研究主机默认启用四项可选组件。需要显式选择的 `rsi` 组件不属于默认组件，也不包含在 `full` 中。以远程作业调度为主的站点可以在预检和发布时选择 `core`。全新轻量站点运行 HTTPS 网关和 CPU 训练服务，开发机仍需构建工作台，目标机仍需安装核心研究依赖。

```bash
python3 scripts/deploy_project.py simulation --preflight --research-components core
python3 scripts/deploy_project.py simulation --deploy --research-components core
```

`full` 启用全部组件，也可用逗号组合 `studio`（MuJoCo 和 Studio 监听服务）、`usd`（OpenUSD 和 OpenCV）、`assistant`（Node 助手）、`astra`（锁定版本的世界工具）及 `rsi`（递归自我改进，需显式启用）。`full` 不包含 RSI，缺少组件记录时也不会启用它，只有显式写出 `rsi` 才会安装。`--research-components full,rsi` 无效，请使用 `studio,usd,assistant,astra,rsi`。每次显式选择都替换上一组选项。省略该参数时沿用已发布的选择，尚无组件记录的旧安装按四个标准组件处理。例如 `--research-components studio,usd` 启用这两项。升级保留既有环境、数据和账户。候选版本安装并检查所选组件，通过后切换服务；验收失败时恢复原服务集合。在 **Settings → Components** 可查看已发布的启用状态。

研究主机默认要求 GPU 空闲。若另一项目正在独立运行 Python GPU 任务，可以显式指定其物理目录。检查预检返回的 `gpu_processes.exempt`（已确认的外部进程）、`gpu_processes.blocking`（阻止发布的进程）和 `pending_work`，然后在同一命令中把 `--preflight` 替换为 `--deploy`。每个获准继续运行的进程，其工作目录和 Python 入口脚本均须位于指定项目内。归属不明的进程、运行中的 DOZO 作业、DOZO 服务占用的 GPU 或未释放的 DOZO 租约仍会阻止发布。外部任务继续运行。

```bash
python3 scripts/deploy_project.py simulation --preflight --external-gpu-root /srv/experiments/other-training
```

安装 `rsi` 后，预检会在 `pending_work` 中列出活跃的演化线，并在停止接纳新一代之前阻止部署。在研究主机上执行 `run` 后面打印的命令。它会把 `PYTHONPATH` 指向已安装的运行目录，并使用其中的虚拟环境。命令会等正在接纳的任务登记完成。重复预检，等所有代运行结束后再部署。**每次网关重启都会清除暂停接纳标记。** 若部署前网关重启，重新执行 `drain` 并再次预检。若取消维护，将同一命令中的 `drain` 改为 `undrain`。[RSI 发布](rsi.zh-CN.md#代码变化与发布)

独立的 `jetson` 角色用于更新设备服务。仅更新研究主机平台会沿用现有账号数据库，无需在 Jetson 上执行部署。

已有 SSH 复用连接时，可加 `--ssh-control /path/to/socket`。部署账户和已有安装目录可用 `--user`、`--root` 覆盖。开发机将前端依赖安装到 `workbench/node_modules/`，构建产物放在 `workbench/dist/`。研究主机从 `/opt/dozo/current/workbench/` 提供发布版，Jetson 安装设备服务。新增并锁定的组件为 Radix Select 2.4.1（固定选项）、Downshift 9.5.0（可自行输入的建议栏）、Media Chrome 4.19.5（录像播放）。[Radix Select](https://www.radix-ui.com/primitives/docs/components/select) · [Downshift](https://www.downshift-js.com/use-combobox/) · [Media Chrome](https://www.media-chrome.org/docs/en/react/get-started)

同一台主机有独立系统盘时，可在发布命令后加 `--backup-dir $HOME/dozo-backups`，把本次备份和恢复演练存放在系统盘。默认备份位于安装目录旁的 `dozo-backups`。发布结果会给出实际保存路径。

### 发布和恢复研究主机

如需将上传和维护安排在不同时间，先在源码目录执行暂存命令。

```sh
python3 scripts/deploy_project.py simulation --stage-only --preserve-owners
```

暂存命令将文件和发布工具上传到研究主机的私有临时目录，校验后输出该目录及 `activate_on_host` 命令。上传时可继续使用现有服务。进入维护窗口前，等待已接受的作业结束，确认无其他实验写入进程。记下研究网页服务、训练监督服务和 MuJoCo Studio 哪些正在运行，再停止这些服务。若安装目录有多个文件所有者，在执行激活的同一远程终端先运行 `sudo -v`。文件复制与清理使用相应权限，运行环境准备和账号检查使用服务账户。

Studio 服务空闲时只保留回环监听端口。首次连接时启动原生查看器，有浏览器观看状态流时才推进回放。连续 60 秒无人观看后回收渲染进程；再次使用原隧道即可唤醒。发布验证会主动打开一次实际 Studio 页面。

在研究主机上创建私有备份。以下命令使用暂存的脚本。先把 `stage` 设为暂存命令输出的目录。创建完成后将输出的清单 SHA-256 单独保存。备份含账号信息和私钥，须限制访问。

```sh
root=/opt/dozo/current
backup_parent="$(dirname "$root")/dozo-backups"
install -d -m 700 "$backup_parent"
backup="$backup_parent"/state-$(date -u +%Y%m%dT%H%M%SZ)
python3 "$stage/overlay/deploy/research_backup.py" create "$root" "$backup"
```

执行输出的激活命令。暂存的候选安装通过硬链接复用未变化的普通文件，其 Python 环境、账号和私钥均使用独立副本。激活前检查全部文件、账号凭据和前端构建，然后用一次文件系统操作同时交换新旧目录。Linux 安装目录及其同级目录须在同一文件系统，并支持 `renameat2` 目录交换。安装目录包含其他挂载点时会在复制前中止。为独立副本和新文件预留空间。若发布中断，可从已验证的暂存版本再次激活。主机中断后残留的候选目录可能含有过时数据，应从当前安装重试。完成后恢复维护前运行的各项服务，在代码仓库核对已安装文件。

```sh
python3 scripts/deploy_project.py simulation --verify-only
```


恢复目标必须是尚未存在的新目录，已有安装和备份都会受到保护。备份和恢复会检验文件内容、路径、权限和链接。切换服务前，可使用不同权限的用户登录，核对实验归属与录像，检查关联数据集和训练曲线，再计算检查点和 Hub 权重的摘要。命令输出备份年龄和恢复时长，可作为演练记录。

```sh
python3 "$stage/overlay/deploy/research_backup.py" verify "$backup" --manifest-sha256 "$manifest_sha256"
python3 "$stage/overlay/deploy/research_backup.py" restore "$backup" "$recovery_root" --manifest-sha256 "$manifest_sha256"
```

[恢复测试](../tests/test_research_recovery.py) 使用真实读写接口检查独立恢复目录。[发布测试](../tests/test_project_release.py) 在多个发布边界强制退出安装进程，启动新的本地 HTTP 服务，核对网页、后端和发布记录是否一致，并验证重试。

## 迁移早期源码目录布局

预检、发布和备份会识别将实验记录存放在源码目录中的旧安装。即使旧 Python 包和发布清单已被删除，磁盘上仍可能保留旧实验。遇到此项提示时，请保留原安装，停止所有写入，并使用该安装对应版本的备份工具。将备份还原到独立目录并验证清单，再将各条原生运行记录复制到新安装的 `var/runs/`，保留原运行标识、目录层级及文件内容。保存封存的备份及原始发布清单。在迁移副本上验证回放哈希、账户访问、数据集路径和检查点绑定后，再切换服务。历史配置或记录中的绝对路径可能需要按现场实际位置建立映射。

从源码目录运行 `python3 scripts/check_publications.py --root /path/to/install` 可只读核对旧安装。检查覆盖数据集、训练、VLA、场景、场景运行和网页仿真授权，列出缺少原生记录的授权及准备中或失败的发布。修复历史授权前请核对场景文件索引或单次运行报告。仅凭启动计划或空日志无法确认运行已经发布。新版的发布失败也记入管理员审计日志。
