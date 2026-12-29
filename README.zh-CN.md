<p align="center">
  <a href="https://dozo.soraw.si">
    <img src="docs/images/mark.svg" width="64" alt="DOZO 标志：机械臂构成字母 D">
  </a>
</p>

<h1 align="center">DOZO</h1>

<p align="center">
  面向物理人工智能研究的开源平台<br>
  <sub>by CyPhAI Labs</sub>
</p>

<p align="center">
  <a href="https://dozo.soraw.si"><strong>dozo.soraw.si</strong></a>
  · <a href="README.md">English</a>
  · <a href="docs/handbook/start.zh-CN.md">使用手册</a>
  · <a href="docs/architecture.zh-CN.md">架构</a>
  · <a href="docs/contributing.zh-CN.md">参与开发</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/Node.js-22.19%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.19 或更新">
  <img src="https://img.shields.io/badge/Research%20host-Ubuntu%2024.04%20x86--64-E95420?logo=ubuntu&logoColor=white" alt="Ubuntu 24.04 x86-64">
  <img src="https://img.shields.io/badge/Isaac%20Sim-5.1.0-76B900?logo=nvidia&logoColor=white" alt="Isaac Sim 5.1.0">
  <img src="https://img.shields.io/badge/MuJoCo-4.0.1-0B3D2E" alt="MuJoCo 4.0.1">
  <img src="https://img.shields.io/badge/License-Apache--2.0-111111" alt="Apache-2.0">
</p>

<p align="center">
  <img src="docs/images/hero.jpg" alt="DOZO 字标，旁边是一台 Franka 机械臂，夹持连接件对准键槽工装">
</p>

DOZO 把一次实验从实体采集送进仿真，经过数据集和训练，再回到仿真评测和硬件部署。场景、策略看到的观测、实际执行的控制、检查点和回放，都连回原来的标识。研究主机提供浏览器工作台、仿真、数据集和训练。调试完成的 Jetson 工作站提供采集，也可以运行部署后的检查点。站点可以在接上工作站之前先运行。

## 安装 DOZO

| 角色 | 平台 | 需要什么 |
| --- | --- | --- |
| 构建与预演 | macOS 或 Linux | Git、Bash、make、[uv](https://docs.astral.sh/uv/)、Node.js 22 LTS 上的 22.19 或更新版本，以及 npm。Python 3.12 由 uv 安装。Mac 可以用 Homebrew 的 `node@22`。 |
| 研究主机 | Ubuntu 24.04，x86-64，systemd | 一个非 root 服务账号。这台机器负责 HTTPS 网关、MuJoCo Studio 和训练服务。同一台机器上的第二套完整安装需要单独的虚拟机。 |
| GPU 训练 | 可选的 NVIDIA 驱动和方法自己的环境 | 新装的网关可以没有 GPU。学习类微调使用该方法声明的 CUDA 环境。 |
| 设备站 | 可选的 Jetson 工作站 | 已登记的相机和机械臂。工作站离线时，研究主机仍可打开已完成的记录。 |
| 浏览器 | 当前的桌面浏览器 | 操作员打开 `https://<research-host>:<port>/workbench/`。网关默认端口 8765。Studio 监听本机回环，端口 8769。 |

Isaac Sim、模型权重和实体工作站都是可选项。

### 先检查源码副本

在源码副本的根目录运行。这个例子使用 CPU，自己生成图像，不需要 GPU、机器人、下载的权重或模型账户。

```bash
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

脚本第一次故意指错。环境返回失误后，它提交积木内部一个已知像素。最后一行是 `('target_verified', 2)`。这检查观测、决策和反馈是否接上。接入视觉语言模型时，按[研究指南](docs/research.zh-CN.md)选择服务并在本地配置凭据。

### 在自己的电脑上运行

在 macOS 或 Linux 上，先装好 Git、Node.js 22 LTS（22.19 或更新）和 uv，然后执行：

```bash
bin/dozo start
```

这条命令会构建当前源码，安装到 `~/.dozo`，提示设置管理员密码，并打开工作台。按 Ctrl+C 停止。启动仿真需要 NVIDIA GPU。详见[在自己的电脑上运行 DOZO](docs/local-app.zh-CN.md)。

### 安装研究主机

设备名、主机地址、密钥和标定都属于这次安装。下面的地址只是文档示例。

```bash
python3 scripts/setup_site.py --help
python3 scripts/setup_site.py --research-host 192.0.2.10 --workcell-host 192.0.2.11
```

只要研究主机时，去掉 `--workcell-host`。安装程序把 `configs/project/site.local.json` 写成仅所有者可读。示例策略的服务和模型写在 `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json`。改完后重启网关。

先构建工作台，再安装研究主机。把 `DOZO_USER` 和 `DOZO_ROOT` 设成那台机器上的服务账号和发布路径，例如 `/srv/research/current`。

```bash
git submodule update --init third_party/roarm_ws
make setup
make build
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --preflight
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --deploy
```

打开 `https://<research-host>:<port>/workbench/`。SSH 别名、管理员密码和服务检查的完整步骤在[安装手册](docs/agent-deployment.zh-CN.md)。逐项字段在[站点配置](docs/site-setup.zh-CN.md)。升级、备份和发布回执在[运维指南](docs/project-operations.zh-CN.md)。

## 能做什么

浏览器工作台是这个平台的操作界面。研究主机保存记录。下面这条回路是采集、仿真、数据、训练、评测，然后回到硬件。

| 区域 | 可以做的事 |
| --- | --- |
| **仿真** | 在场景编辑器里搭建场景、保存版本，用 Isaac Sim 或 MuJoCo 运行。照片、短视频或多个 RGB-D 视角也可以[重建成场景](docs/photo-reconstruction.zh-CN.md)。随发行附带的桌面任务是黄色方块抓取。Isaac 还有 D455 工作站重建预设。完成的 Isaac 舞台可以在 Isaac Lab 里回放。 |
| **World transfer** | 把一次观测做成变体世界、示范、OpenVLA 微调、留出评测，以及可选的交接给已调试的工作站。入口是 **Simulation → World transfer**。 |
| **数据** | 录制示范、标注，并发布不可变的数据集版本。也可以[从 Hugging Face 导入](docs/integrations.zh-CN.md)固定版本的模型和数据集。 |
| **训练** | 把已注册的方法排到选定的 GPU 上。训练运行保留曲线、检查点，以及它使用的数据集版本。 |
| **评测** | 打开一次运行、它的原生结果和回放。给检查点或基准打分。 |
| **Model arena** | 把已发布的模型、协议和本实验室自己的结果放在一起看。 |
| **Studies** | 把实验登记成研究，分阶段运行。扫参可以分到多台机器上，每个结果都固定代码版本和文件摘要。见[研究](docs/studies.zh-CN.md)。 |
| **RSI** | 分代改进一件产物，例如一张规则表。每个版本和批准都保留，回滚会新增一个版本。这是可选组件。见[RSI](docs/rsi.zh-CN.md)。 |
| **Compute** | 用一条命令接入实验室的 GPU 机器。DOZO 把研究运行放到有空位的机器上，可以只在夜间和周末使用共用机器，并按工作区统计 GPU 小时。见[计算资源](docs/compute.zh-CN.md)。 |
| **工作区** | 团队按工作区分配查看者和编辑者角色，审计日志列出登录、权限变更和资源操作。见[工作区](docs/handbook/workspace.zh-CN.md)。 |
| **科研助手** | 在工作区里提问。它可以查找运行、数据集和 Arena 记录。保存文本文件、刷新 Arena 数据等操作默认先等待批准。它没有主机 shell，也不能控制机器人。 |
| **硬件** | 登记设备型号和单台设备，然后标定工作站。实体反馈与仿真成功分开保存。 |

一次运行的编号、保存的条件、观测和结果放在一起，见[实验记录](docs/experiment-records.zh-CN.md)。整个实验室从一个需要登录的入口访问，见[HTTPS 网关](docs/gateway-https.zh-CN.md)。

这条回路在 DOZO 里的名称是 **World transfer**。它包括从相机画面重建、技能召回，以及可选的交接给已调试的工作站。Workcell 是实体工作站：它可以提供采集，调试完成的工作站也可以接收交接。步骤见[世界迁移指南](docs/world-transfer.zh-CN.md)。

## 这一版带的策略和模型

`python -m dozo.robot_learning.registry` 会打印这张表，而且不加载权重。操作列来自 [configs/robot_learning/methods.json](configs/robot_learning/methods.json) 里声明的能力。

| 方法 | 类型 | 现在能做的操作 |
| --- | --- | --- |
| **Agentic Policy Base** | 工具策略 | `decide`。每一步请求一个具名工具，并对照观测做检查。脚本提供者在 CPU 上运行。站点可以把同一条循环接到 Codex、OpenAI 或 Anthropic。 |
| **World Learning** | 轨迹策略 | `fit` 和 `decide`。面向 MuJoCo 黄色方块抓取的、以相机为条件的抓取策略。拟合使用岭回归。 |
| **OpenVLA** | RGB 到动作 | `finetune`、`decide`、`deploy` 和 `multi_gpu`。一张 RGB 图像加一条指令，从本地检查点得到一个动作。World transfer 用它做跨世界微调。 |
| **MolmoAct 2** | 发布方训练器 | `pretrain` 和 `finetune`，起点是固定的 Ai2 检查点。 |
| **π0.5** | 发布方训练器 | `finetune`，起点是固定的 openpi 检查点。 |
| **Xiaomi Robotics 1** | 发布方训练器 | `finetune`，使用发布方的 5B 后训练配方。 |
| **WALL-OSS-1** | 目录条目 | 列出名称，供 Arena 和注册表引用。这一版没有它的训练入口。 |
| **Residual linear** | 世界模型 | `fit` 和 `predict_state`。预测下一时刻的实测状态。抓取通道使用抬升、指垫接触和桌面接触。关节通道还会用上已执行的双臂命令。 |

还有两个控制器不是学习得到的策略。视觉目标定位在 MuJoCo 的黄色方块任务里把一个像素交给原生抓取控制器，在 Isaac Sim 的 D455 工作站重建里找出方块。张爪控制是黄色方块任务的对照基线，两个仿真器都有。

岭回归是 World Learning 和 residual-linear 拟合共用的数值方法。另一类策略作为自己的方法包，通过[机器人学习指南](dozo/robot_learning/README.zh-CN.md)加入。[examples/policies/rgb_linear](examples/policies/rgb_linear) 里的包是注册示例，不是已部署的策略。

## 场景

这些画面来自公开网站 [dozo.soraw.si](https://dozo.soraw.si)。网站上也可以按引导走一遍工作台。

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/insertion-train.webp" alt="近景：Franka 夹爪把橙色连接件按入键槽工装"><br><sub>把键槽连接件按入工装</sub></td>
    <td align="center" width="33%"><img src="docs/images/insertion-deploy.webp" alt="Franka 机械臂把连接件送向工装"><br><sub>送到工装上方</sub></td>
    <td align="center" width="33%"><img src="docs/images/insertion-verify.webp" alt="连接件留在工装里，夹爪已经松开"><br><sub>松开后仍留在工装中</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/images/workcell-rgb.webp" alt="桌面机械臂和黄色方块的 RGB 画面"><br><sub>桌面 RGB</sub></td>
    <td align="center" width="50%"><img src="docs/images/station-replay.webp" alt="同一工作站的回放画面，机械臂夹着黄色方块"><br><sub>同一工作站的回放</sub></td>
  </tr>
</table>

## 从场景到结果

Agentic robotics、视觉语言动作和世界模型共用[场景定义](dozo/scenes)、[数据集版本](dozo/data)、[训练运行](dozo/training)和[评测](dozo/robot_learning/evaluation)。模型建议、已执行的控制和实测结果分开保存。源码从上面表格里的包进入：[Agentic Policy Base](dozo/robot_learning/policies/agentic_robotics/agentic_policy_base)、[VLA](dozo/robot_learning/policies/vla) 和[世界模型](dozo/robot_learning/world_models)。

1. 在 **Simulation** 里创建场景，加入资产和机器人，然后保存版本。[场景编辑器](docs/scene-studio.zh-CN.md)
2. 录制示范并发布数据集版本。在 **Training** 里选择方法、GPU 和预算。[数据与训练](docs/data-training.zh-CN.md)
3. 在同一场景选择检查点，或运行基准，然后查看控制、结果和回放。[评测](docs/robot-benchmarks.zh-CN.md)
4. 从一次采集走到变体世界和交接时，留在 **World transfer**。[世界迁移](docs/world-transfer.zh-CN.md)
5. 接入实体工作站时，登记设备、绑定驱动并标定。[硬件调试](docs/physical-station.zh-CN.md)

另一种机器人需要兼容的控制单位、反馈和任务评测器。新的硬件、数据集、模型和算法通过[接入规范](docs/integrations.zh-CN.md)登记。

## 开发

```bash
git submodule update --init third_party/roarm_ws
uv pip install -r requirements-dev.txt
make lint PYTHON=python
make test-python PYTHON=python
```

`make setup` 和 `make build` 生成 TypeScript 工作台。`make rehearse-gateway PYTHON=python` 在回环地址上启动一个临时网关，退出时删除。浏览器测试和两种安装布局见[运维指南](docs/project-operations.zh-CN.md)。

## 许可

DOZO 自研代码和文档使用 [Apache-2.0](LICENSE)。依赖、网格、字体、数据集和模型条款见[第三方声明](THIRD_PARTY.md)。站点配置、实验档案、私有凭据和本地安装的权重不进入公开源码树。
