# 安装自己的 DOZO 平台

[English](deployment.md) · [全新安装与验收](agent-deployment.zh-CN.md) · [配置参考](configuration.zh-CN.md) · [部署与恢复](project-operations.zh-CN.md)

DOZO：面向物理人工智能研究的开源平台。采集进入仿真、数据集和训练，再回到评测和硬件部署。研究主机运行 HTTPS 网关、存储、仿真和训练。工作站提供实时观测，调试完成后也可以运行部署的试验。选择适合自己的 Linux 服务账户、安装目录、显卡和模型运行环境。原子升级需要在安装目录的父目录中创建临时同级目录的权限。已有安装应先备份私有数据库、账号、凭据和实验记录，并处理预检报告指出的目录迁移。

## 配置现场信息

在源码目录运行以下命令，将示例地址换成自己的地址。只做软件实验时可以省略设备站参数。

```bash
python3 scripts/setup_site.py --research-host 192.0.2.10 --workcell-host 192.0.2.11
python3 scripts/setup_site.py --help
```

配置写入私有文件 `configs/project/site.local.json`。浏览器入口、操作员地址、角色名称、相机序列号与串口绑定由安装者设置。模型服务凭据通过本地登录或私有环境设置。检查自己域名或地址的 HTTPS 信任后，再为管理员配置凭据。[HTTPS 指南](gateway-https.zh-CN.md)

## 构建与安装

在构建机上准备 Python 3.12、Git 和 Node/npm。网页模型使用固定版本的机器人描述。按实验需要安装原生引擎、驱动和模型环境。

```bash
git submodule update --init third_party/roarm_ws
make setup
make build
python3 scripts/deploy_project.py simulation --help
```

将服务账号和安装目录放在当前终端的 `DOZO_USER`、`DOZO_ROOT` 变量中，核对预检的目标与备份后再发布。

```bash
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --preflight
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --deploy
```

通过自己配置的 HTTPS 地址访问 `/workbench/`。安装目录内的 `runtime/` 保存平台源码，`var/runs/` 保存原生实验记录。保存升级回执，单独备份账号、实验、密钥及标定。接入物理设备时，在素材库注册实例、关联驱动、启用观测，再完成[现场调试](physical-station.zh-CN.md)。

科研助手的模型配置、审批、会话恢复和运行环境维护见[科研助手操作指南](research-assistant.zh-CN.md)。
