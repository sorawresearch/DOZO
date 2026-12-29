# 在自己的电脑上运行 DOZO

[English](local-app.en.md) · [安装研究主机](agent-deployment.zh-CN.md)

`bin/dozo` 在 macOS 或 Linux 上为单个用户安装并运行 DOZO。它不需要 systemd、sudo 或服务账号，只监听本机。要供实验室共用，请安装[研究主机](agent-deployment.zh-CN.md)。

## 启动和停止

先安装 Git、Node.js 22 LTS（22.19 或更新）和 [uv](https://docs.astral.sh/uv/)，再从源码目录执行：

```bash
bin/dozo start
```

首次启动会下载数百 MB 的 Python 包，然后提示为 `admin` 账号设置密码。浏览器会打开 `https://127.0.0.1:8765/workbench/`。证书由 DOZO 在本机签发，所以浏览器第一次会显示警告。

按 Ctrl+C 停止 DOZO。已经在运行的实验会自行完成。

要在任意目录运行 `dozo`，把它链接到 `PATH` 中的目录，例如 `ln -s "$PWD/bin/dozo" ~/.local/bin/dozo`。

## 可用功能

| 功能 | 要求 |
| --- | --- |
| 工作台、场景编辑器、数据集、Model Arena、CPU 训练队列 | 上述工具即可 |
| 研究助手 | 在工作台中填写模型服务的密钥 |
| 启动 MuJoCo 仿真 | 带 NVIDIA GPU 和驱动的 Linux，`ffmpeg`、`libegl1`、`libgl1`，以及[已配置的视觉模型](configuration.zh-CN.md) |
| Isaac Sim、GPU 训练、实体工作站 | 与研究主机的配置相同 |
| World transfer 重建 | 需要单独安装的工具，见[世界迁移](world-transfer.zh-CN.md) |

## 选项

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `--home DIR`（写在命令之前）或 `DOZO_HOME` | `~/.dozo` | 安装和数据目录，须位于源码目录之外。 |
| `--port N` | 8765 | HTTPS 端口，1 至 65535。保存后用于以后的启动。 |
| `--studio-port N` | 8769 | MuJoCo Studio 端口，1 至 65535，不能与 HTTPS 端口相同。保存后用于以后的启动。 |
| `--no-browser` | 关闭 | 只输出地址，不打开浏览器。 |
| `--no-update` | 关闭 | 直接运行已安装的版本，不构建源码。 |

例如，`bin/dozo --home /data/dozo start --port 9000` 把所有内容保存在 `/data/dozo`，并使用 9000 端口。`DOZO_PYTHON` 可指定另一个 Python 3.12 或更新的解释器。安装和更新仍需要 uv。

## 更新

更新源码后重新启动：

```bash
git pull
bin/dozo start
```

每次启动都会构建源码，并与已安装的版本比较。更新一次性切换，并保留账号、设置和实验。如果有作业尚未完成，DOZO 会先启动已安装的版本，在以后启动时再更新。

## 数据与恢复

| 主目录下的路径 | 内容 |
| --- | --- |
| `current/var/` | 账号、私钥、数据集和实验 |
| `current/configs/project/site.local.json` | 端口和其他站点设置 |
| `logs/` | 网关、训练进程和 Studio 的输出 |

备份前先停止 DOZO，再复制整个主目录。删除该目录会移除 DOZO 及其全部数据。

- **忘记密码：** 执行 `bin/dozo set-password`。
- **端口被占用：** 用 `--port` 或 `--studio-port` 选择其他端口。
- **提示已在运行：** 消息会列出进程号。如果终端曾被强制关闭，用 `kill` 结束这些进程后重新启动。
- **某个服务反复重启：** 查看 `logs/` 中对应的文件。
