# 配置 DOZO 安装环境

[English](site-setup.en.md) · [部署指南](deployment.md)

在源码仓库根目录使用 Python 3 运行安装配置。只跑仿真时配置一台研究网关即可，需要采集真机数据时再接入工作站。

使用 `--research-port` 设置网关端口（默认 8765），使用 `--studio-port` 设置本地 Studio 端口（默认 8769）。取值范围为 1 至 65535，请选择两个不同的可用端口，例如 `--research-port 18731 --studio-port 18732`。

## 用 YAML 维护站点设置

把[带注释的样例](../configs/project/site.example.yaml)复制为 `configs/project/site.local.yaml`，根据站点修改。用安装配置所用的 Python 环境执行以下命令。

```sh
uv pip install -r scripts/setup-requirements.txt
python scripts/setup_site.py --from-file configs/project/site.local.yaml
```

已有私有配置时在命令末尾加 `--update`。更新时未写入的字段保留已保存值，首次创建时继承默认值，列表整体替换。命令行显式指定的字段最后生效。通过校验后才会原子写入仅所有者可读写的 JSON；网关和设备站都读取这份运行配置。修改 YAML 后，再执行一次发布命令。网页保存的监听设置单独持久化，优先级更高。密钥由独立的凭据设置管理。实验快照和基准协议继续使用 JSON，方便复核每次实验的精确输入。

## 创建私有配置

```bash
python3 scripts/setup_site.py
python3 web/site_config.py
```

第一行创建 `configs/project/site.local.json`，文件只允许所有者读写。第二行校验生效的配置，并输出浏览器可见设置的版本指纹。初始网关仅监听本机回环地址的 8765 端口，工作站和硬件采集均关闭。公开模板 `configs/project/site.json` 提供通用默认值。Python 服务和原生相机采集程序会优先使用本机的私有文件。

要从局域网访问，请设置网关实际使用的 IPv4 地址，以及浏览器将打开的 HTTPS 来源。以下地址和域名为文档示例，使用时请替换。

```bash
python3 scripts/setup_site.py --update \
  --research-host 192.0.2.40 --browser-origin https://robotics.example:8765 \
  --label 'research=Simulation server'
```

`--research-host` 同时设置监听地址。要监听所有网卡，可加上 `--listen-host '*'`。节点间通信使用 IPv4。浏览器入口支持 HTTPS 域名和指定端口。客户端信任证书的步骤见 [HTTPS 指南](gateway-https.zh-CN.md)。

## 接入物理工作站

先确认工作站地址、相机机身或 SDK 显示的序列号，以及需要接入的串口在 `/dev/serial/by-id/` 下的稳定路径。把实测值填入以下环境变量，仅传入需要采集的设备。

```bash
python3 scripts/setup_site.py --update \
  --workcell-host "$STATION_IPV4" --camera-serial "$CAMERA_SERIAL" \
  --arm-port "arm_A=$ARM_SERIAL_PATH" \
  --label 'workcell=Optics bench' --label 'camera=Overhead camera' \
  --label 'arm_A=Bench manipulator'
```

新网关首次使用时会按这些绑定选定采集器。已经保存的设备接入状态会随升级保留。随后可以在 **Hardware → Status** 或 Spatial 页面管理设备接入。配置命令本身只写文件，不会向设备发指令。两个内置机械臂通道对应串口驱动的槽位，用户可在 Hardware library 中自定义模型、设备实例和外部观测通道。可选的 [设备及模型绑定示例](../configs/project/hardware-inventory.example.json) 可以复制修改，然后导入尚无设备登记的网关。

在研究网关的发行目录中，本机管理员可以通过以下命令导入已编辑的清单。后续登记和绑定可以在 **Hardware → Devices** 中操作。

```bash
runtime/.venv/bin/python deploy/hardware_site_inventory.py --root "$PWD" --profile "$INVENTORY_JSON"
```

| 参数 | 用法 |
| --- | --- |
| `--label ROLE=NAME` | 为 `research`、`workcell`、`camera`、`arm_A` 或 `arm_B` 设置显示名称。 |
| `--operator-client IPV4` | 显式信任需要执行现场操作流程的客户端。请填私有局域网或 tailnet 客户端的直连地址，多台设备分别传入。 |
| `--browser-origin HTTPS_URL` | 为每个允许的 HTTPS 访问入口传入一次。提交入口或操作员客户端时会整体替换对应列表。 |
| `--from-file PROFILE` | 从原有私有 schema-v1 配置创建本机文件，保留其中已经接入的硬件绑定。 |
| `--update` | 只修改此次指定的字段，校验通过后才替换原文件。 |
| `--output PATH` | 选择私有配置的保存位置。部署时用 `--site-profile` 指定该路径。 |

自定义站点配置时，给 `--output` 和 `--site-profile` 传入同一路径。可使用仓库外的私有目录，或使用 `configs/project/lab.local.json` 这样的文件名。为避免站点信息进入发行包或远程计算包，两个命令都要求 `configs/` 下的私有配置以 `.local.json` 结尾，并拒绝 `dozo/` 下的配置。已有自定义配置如不符合要求，请在打包或部署前手动移动文件。命令不会自动迁移旧文件。

如需自定义智能体模型，可在公开的 `policy.json` 旁边放置私有配置 `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json`。模型服务凭据由本地凭据存储或环境变量提供。SSH 私钥、账号密码、硬件编号、标定数据和设备清单应保存在本地部署环境。公开发行包排除 `site.local.json`。网关和工作站使用同一份私有配置。升级已有安装时，已有私有文件优先。变更时请在各个受影响节点更新实际生效的私有文件，校验后重启相应服务。部署参数 `--root` 选择安装路径，`--user` 选择服务账号。

例如，在私有文件中选择模型提供方，并列出此账号可使用的模型。将下面的两个示例 ID 换成真实模型 ID，在实际执行推理的主机通过环境变量设置服务凭据。

```json
{
  "provider": "openai",
  "model": "your-default-model-id",
  "models": ["your-default-model-id", "your-second-model-id"]
}
```

模型权重、数据集和可选训练环境可以放在发行目录之外。OpenVLA 示例从 `/opt/dozo/models` 和 `/opt/dozo/datasets` 读取数据，基础模型运行时默认位于 `/opt/dozo/foundation`。要运行相应训练配方，请先按实际位置配置路径并安装该模型依赖。[基础模型训练](foundation-training.zh-CN.md)

首次部署会为管理员账号生成不可公开使用的随机凭据。首次登录前，请在主机控制台的实际安装根目录执行以下命令，输入两次自行选择的管理员口令。输入过程不回显。

```bash
runtime/.venv/bin/python deploy/accounts.py --root "$PWD" set-password admin
```

使用可选的 SSH 标定采集程序时，`DOZO_SSH_USER` 和 `DOZO_WORKCELL_ROOT` 分别指定工作站服务账号和发行目录。标定需要与实际绑定硬件对应的测量样本。Spatial 中的默认位置仅供示意，空间对齐请使用实测结果。
