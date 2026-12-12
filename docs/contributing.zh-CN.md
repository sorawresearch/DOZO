# 参与 DOZO 开发

[English edition](../CONTRIBUTING.md) · [项目首页](../README.md) · [架构与数据契约](architecture.zh-CN.md)

DOZO：面向物理人工智能研究的开源平台。一次采集经过仿真、三个学习方向和训练，再回到评测和已调试工作站上的部署。

## 从 CPU 示例开始

使用 Python 3.12，在普通源码副本中执行以下命令即可验证基本环境。示例会在内存中生成一张 RGB 图像。策略第一次指错像素，在收到反馈后第二次找到了黄色积木。最后一行给出结果和决策次数。首次运行无需显卡、机械臂或模型服务账号。

```bash
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

## 改动应该放在哪里

- 新算法放在 [dozo/robot_learning](../dozo/robot_learning) 下的相应方向。共享的仿真连接放在 [dozo/simulation](../dozo/simulation)，数据契约放在 [dozo/data](../dozo/data)，作业队列和检查点生命周期放在 [dozo/training](../dozo/training)。评测器独立记录实际结果。
- 算法默认配置放在 [configs/robot_learning](../configs/robot_learning)。站点、共享物理参数、设备与操作员覆盖值各有归属。[配置手册](configuration.zh-CN.md)给出了字段、例子和校验方法。示例输入放在 [examples](../examples)，与来源、单位和使用条款一起维护。
- 代码、标识符、注释、页面文字和可执行示例使用英语。Python 文件和函数使用 snake_case，类与 React 组件使用 PascalCase；React hook 沿用 use 前缀。用户可见行为变化时，同时更新中英文操作指南。

## 怎样写清科研代码

数组跨模块流动时，在定义它的接口说明形状、各轴含义、单位、坐标系、控制时间段与缺失值。例如原生双臂命令有 14 个量，而单臂场景示范保存的是一个时间段内实测的 TCP 位移及夹爪标签。模型建议的动作、控制器实际执行的动作、随后测得的状态应分别命名和保存。把校准与归一化条件绑定到定义它们的数据或模型版本。

更换内部实现时，使用旧实验的命令、导入路径、配方和检查点验证兼容性。注释放在需要解释科学约定、前置条件和处理原因的位置，尽量和实际计算放在一起。

## 提交前验证

在已经激活的虚拟环境和仓库根目录运行完整的 CPU 开发检查。

```bash
git submodule update --init third_party/roarm_ws
uv pip install -r requirements-dev.txt
make lint PYTHON=python
make test-python PYTHON=python
```

Python 检查固定使用 `.python-version` 中的 3.12，换成其他小版本会提示并停止。不指定 `PYTHON` 时，使用 `make setup` 创建的 `.venv`。

前端修改还需运行 `make setup` 和 `make test-browser`。双角色安装检查需要相应的上游源码、模型资源与构建产物。[运维指南](project-operations.zh-CN.md)说明了所需环境。提交说明应分开列出实际执行的检查、本机跳过的项目和已有的真机证据。

开源准备还包括核对[第三方声明](../THIRD_PARTY.md)与实验材料公开范围。DOZO 自研部分采用 [Apache License 2.0](../LICENSE)。请把现场凭据、私有采集和本机设置保存在私有位置。

## 制作独立的源码发布包

核对 Git 暂存区的文件和子模块版本，包括新文件。将本地配置、凭据和实验记录保存在私有目录。从仓库根目录执行 `python3 scripts/export_public_source.py ../DOZO-public.bundle`。工具按暂存区生成只有一个初始提交的仓库，独立克隆验证其内容。现有工作分支与远端不受影响。使用 `git clone ../DOZO-public.bundle DOZO-public` 检查发布版，再选择新的远端发布。

## 扩展科研助手

Pi 提供代理循环和模型 SDK。DOZO 的[适配器](../dozo/assistant/runtime/ra-worker.mjs)通过标准输入接收 `init`、`tool_result`、`abort`，通过标准输出返回 `delta`、`message`、`tool`、`end`。[消息适配器](../dozo/assistant/pi_messages.py)把 Pi 的回复和用量转换为 DOZO 的会话字段。网关负责权限、工具执行、审批和存储。检查最新稳定版或准备升级时，在仓库根目录执行以下命令，两个目标目录都须是新目录。

```sh
python3 dozo/assistant/runtime/upstream.py --checkout-latest /tmp/dozo-pi-source
python3 dozo/assistant/runtime/upstream.py --prepare-upgrade /tmp/dozo-pi-packages
```

第一条拉取核验过的源码，第二条在独立目录生成候选依赖清单和锁文件。比较版本、引擎要求和许可证，再把审核后的文件引入 DOZO 分支。若 Pi 调整了公开 API，在适配器中处理，并用多轮对话、审批、取消和部署包测试验证。[升级与验收步骤](../dozo/assistant/runtime/README.md)

新增工具时，在[工具表](../dozo/assistant/tools.py)定义名称、参数和处理函数，在[助手配置](../configs/assistant/assistant.json)设置默认权限。文件和场景工具省略本地处理函数，[网关](../web/ra_resources.py)按同一工具名称分派，并绑定已认证工作区。修改契约时同步更新网关、浏览器及其测试。设置接口接收一个 `changes` 对象，每个变更作用域都须提供完整值和修订号。现有托管提供商的新模型可直接通过目录启用。新增提供商需声明目录格式、工作区默认设置和兼容的推理接口。仅本地服务允许由工作区覆盖地址。

修改界面行为时，更新中英文[助手手册](research-assistant.zh-CN.md)。工作台手册、公开文档和独立导出共用这些章节。运行 `make refresh-guide` 同步汇编，再运行助手与文档的浏览器测试。
