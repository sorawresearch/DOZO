# 从干净检出安装 DOZO

[English](agent-deployment.en.md) · [站点配置](site-setup.zh-CN.md) · [升级与恢复](project-operations.zh-CN.md)

从仓库根目录执行。Mac 或 Linux 可用于构建和演练网关。完整研究服务安装在运行 systemd 的 x86-64 Ubuntu 上。每套系统只安装一组网关、Studio 和训练服务。需要在已有研究服务的机器上演练第二套完整安装时，使用独立虚拟机。

## 1. 确认输入

| 项目 | 安装前需要知道什么 |
| --- | --- |
| 源码与构建机 | 有权限的仓库和确切提交，Git、Bash、make、uv、Node 22 LTS（22.19 或更高）及 npm。Python 3.12 由 uv 安装。 |
| 研究主机 | Ubuntu 24.04 x86-64、服务账户可用的 [uv](https://docs.astral.sh/uv/)（位于 `PATH`、`~/.local/bin` 或由 `DOZO_UV` 指定）、可通过 SSH 登录的普通服务账户、安装系统包和服务的 sudo 权限。所有 Python 解释器与环境都由 uv 管理：部署器把 Python 3.12 安装在版本目录旁边的 `dozo-python/`，受沙箱限制的 Studio 服务也能读取。需要能访问 Ubuntu 软件源、PyPI、uv 的 Python 下载源、固定版本的上游 Git 仓库；本机没有兼容 Node 时还需访问 Node 分发站。 |
| 网络 | 对浏览器公布的 IPv4 地址、监听地址、HTTPS 端口、额外转发入口的完整来源地址。SSH 密钥、跳板机和管理端口可以由独立的 OpenSSH 别名指定。 |
| 存储 | 使用物理绝对路径，例如 `/srv/research/current`。专用父目录应归服务账户管理、允许创建同级目录，所在文件系统需支持原子目录交换。受限的 Studio 服务需要能穿过父目录，避免安装在私有用户主目录。为运行环境、待发布版本、备份、恢复验证副本和数据集分别预留空间。 |
| 实验功能 | 容器 GPU 作业需要驱动和容器运行时，学习策略需要所选模型环境和权重，真机实验需要先登记设备站。可先单独验收研究服务。 |

版本和机器信息保存在现场安装记录中。密码、SSH 私钥、私有站点配置和 CA 私钥留在各自的私有存储中。

## 2. 在 Mac 或 Linux 构建机演练

```bash
git rev-parse HEAD
git --version
node --version
npm --version
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -r requirements-dev.txt
make setup
make build
make rehearse-gateway PYTHON=python
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

演练使用临时目录、随机回环端口、独立数据库、私有 CA 和随机管理员密码。它核对浏览器入口字节与构建哈希、HTTP 跳转、匿名会话拒绝、实际登录和网关重启后的会话。演练结束时删除临时文件。CPU 策略示例的最后一行应是 `('target_verified', 2)`。Linux 工作进程和 GPU 需分别验收。

装有 Homebrew 的新 Mac 可以用 `brew install node@22` 安装 Node，并将 `$(brew --prefix node@22)/bin` 放在 `PATH` 首位。`make setup` 只获取当前构建需要的固定网格子模块。

## 3. 设置目标并预检

替换以下示例地址、账户、SSH 别名和安装目录。SSH 别名写在构建机当前用户的 OpenSSH 配置中；直连公布地址时可省略 `--ssh-host`。

```bash
export DOZO_USER=installer DOZO_ROOT=/srv/research/current
export DOZO_SSH_ALIAS=research-host
python scripts/setup_site.py --research-host 192.0.2.10 --research-port 8765 --studio-port 8769
ssh "$DOZO_USER@$DOZO_SSH_ALIAS" 'id -un; uname -m; python3 --version; df -h /'
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --preflight
```

仅通过隧道访问时，可给远端配置回环站点地址，通过 SSH 别名连接管理端；转发时保持两端端口一致，或在 `--browser-origin` 中登记真实的 HTTPS 来源。初始化生成权限为 0600 的 `configs/project/site.local.json`，再次修改要显式传 `--update`。升级会保留远端已有私有配置。要修改已安装站点，请更新远端对应配置，并按 [HTTPS 指南](gateway-https.zh-CN.md) 验证证书。

新环境的预检应显示 `new_install: true`，活动服务、待处理任务为空，各个运行环境尚未就绪。部署会安装缺少的系统工具。如果发现原有安装或另一个目录拥有同名系统服务，先核对目标；变更端口不能隔离两套同名系统服务。

## 4. 部署、设置账号并验收

```bash
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --deploy
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --verify-only
```

需要管理员输入 sudo 密码时，在部署命令后追加 `--sudo-interactive`。部署器准备运行环境和 HTTPS，启动三项服务，检查入口并记录版本。首次安装后，在研究主机执行以下命令，在隐藏提示中输入两次管理员密码。

```bash
export DOZO_ROOT=/srv/research/current
cd "$DOZO_ROOT"
runtime/.venv/bin/python deploy/accounts.py --root "$PWD" set-password admin
systemctl is-active dozo-sim-viewer dozo-training dozo-mujoco-studio
openssl x509 -in var/dozo/private/pki/authority/root.crt -noout -fingerprint -sha256
```

使用默认站点 CA 时，通过可信通道核对公钥证书指纹，然后配置客户端信任。打开配置的 HTTPS 地址加 `/workbench/`，登录后重新打开一项已保存的工作区内容。在研究主机使用 `curl -fsS -o /dev/null http://127.0.0.1:8769/` 检查 Studio，将端口替换成自己的设置。同一版本再次运行部署应返回 `result: already_installed`。升级后用原密码登录。

| 内容 | 默认相对位置 |
| --- | --- |
| 网关、网页、研究环境 | 安装目录内的 `deploy/`、`workbench/`、`runtime/.venv/`；uv 的 Python 3.12 位于版本目录**上一级**的 `dozo-python/` |
| MuJoCo、USD 和助手进程 | `.mujoco-venv/`、`tools/scene-usd/`、`bin/node`、`runtime/dozo/assistant/runtime/dist/ra-worker.mjs` |
| World transfer 工具 | 安装目录的**父目录**下的 `tools/world_transfer/<revision>/` |
| 账户、实验和版本凭据 | `configs/project/site.local.json`、`var/dozo/`、`var/runs/`、`var/dozo/releases/simulation.json` |
| 维护日志 | 部署输出的私有日志目录，默认在安装目录旁的 `dozo-backups/release-*/` |

交接记录写清提交、角色、目录、实际版本（`uv pip list --python runtime/.venv/bin/python` 和 `bin/node --version`）、版本凭据、日志路径、HTTPS 入口、三项服务的状态，以及实测的功能。训练和仿真效果按对应模型手册单独验收。

## 5. 错误处理与重试

| 现象 | 检查与处理 |
| --- | --- |
| 模型网格或前端构建失败 | 在构建机核对固定子模块、Node 版本和 `npm ci` 的第一条错误。 |
| 手动 SSH 正常，预检却访问了另一台机器 | 预检、部署、验证三条命令使用相同的 `--ssh-host` 和 `--user`。 |
| 无法创建待发布目录或工具缓存 | 检查专用父目录的所有者和可用空间，工具缓存和维护日志也用到该目录。 |
| 依赖安装中断 | 先定位 apt、pip、校验和或 Git 的第一条失败，恢复对应下载来源后原版本重试。 |
| Studio 显示启动但网页打不开 | 检查 `journalctl -u dozo-mujoco-studio -b -n 80`、实际端口和目录访问权限。Studio 通过 systemd 凭据读取私有站点配置。 |
| 浏览器证书或登录失败 | 核对来源地址、CA 指纹和首次控制台设定的口令。升级沿用原凭据。 |
| 更新途中断开 | 读部署报告中的维护日志并核实当前活动目录，然后对相同目标重试。遇到旧版布局或数据校验失败时按恢复指南处理。 |

## Docker 放在哪里

当前网关、SQLite、训练调度和 MuJoCo Studio 用 Linux 原生 systemd 部署。现有发布流程会停写、验证恢复副本并在同一文件系统交换版本目录。Isaac 和 CUDA 实验适合独立容器，按需分配显卡，挂载持久数据，各实验可以选择不同依赖。真机采集服务与 USB 驱动部署在设备站。Mac 可直接演练本机网关。[Docker 持久存储](https://docs.docker.com/engine/storage/volumes/) · [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)

训练环境交付前，按[原生和容器的 GPU 检查点恢复验收](foundation-training.zh-CN.md#单卡验收)实测。
