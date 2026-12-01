# 运行已注册的研究

一项研究（study）是一段 Python 方案，由研究主机按顺序分阶段运行，例如试点、开发和密封阶段。**Studies** 页面用来启动某个阶段、查看进度并显示方案写出的报告。每次运行都会保存参数、父运行、代码版本以及它产生的每个文件的 SHA-256 摘要。下文沿用 DOZO 的英文导航标签。

## 运行一个阶段并阅读报告

1. 选择工作区，打开 [Studies](/workbench/#studies)。注册了多项研究时，在页眉中选择一项。卡片会说明该研究是否使用研究 GPU。CPU 研究运行时对其进程隐藏 GPU，因此可以和 GPU 任务同时进行。
2. 每张阶段卡片显示该阶段最近一次运行的状态。**Run phase** 打开表单。依赖前置阶段的阶段会保持锁定，直到前置阶段在同一工作区内有一次已完成的运行。
3. 检查参数。每个字段都显示说明、范围、单位和默认值。随机种子是普通参数，平台自身不引入任何随机性。阶段有前置阶段时，选择要基于的运行。默认选中最近一次已完成的运行。
4. 选择 **Start run**。页面会打开新运行，并把运行 ID 保留在地址中，因此刷新或重新登录后，该链接仍能打开同一条记录。默认情况下，每个工作区内同一项研究同时只有一次活动运行。其他工作区有各自的额度。
5. 方案运行期间，运行卡片显示方案报告的阶段名称、已完成数和总数，以及运行所在的机器，并链接到 [Compute](/workbench/?view=queue#compute)。有已注册机器接收研究时，表单中的 **Run on** 可选择 Simulation Computer、任意空闲机器或指定机器，见[在已注册的机器上运行研究](compute.zh-CN.md#在已注册的机器上运行研究)。**Cancel run** 会停止方案及其子进程。
6. 已完成的运行显示方案的结论句、带区间和样本数的汇总指标、图表、表格、固定输入和方案声明的局限。**Files** 列出每个已固定文件的大小和摘要。**Log** 显示所捕获输出的末尾，并提供完整日志的链接。**Provenance** 显示模块、解释器、代码版本和注册表版本。

启动和取消运行需要工作区的编辑权限。查看者可以读取运行、报告和文件。其他工作区的运行不会被列出，也无法打开、下载或用作父运行。

## 运行如何结束

| 结果 | 状态 | 含义 |
| --- | --- | --- |
| `completed` | Completed | 方案以状态 0 退出，报告通过校验。它的文件已固定。 |
| `cancelled` | Cancelled | 操作员取消了运行。已写出的文件会保留，但不会固定。 |
| `exit_code` | Failed | 方案以非零状态退出。退出状态和日志会保留。 |
| `invalid_report` | Failed | 方案以状态 0 退出，但没有写报告，或者报告格式错误。页面在报告位置显示原因。 |
| `timeout` | Failed | 运行达到了 `limits.run_timeout_s`。 |
| `supervisor_lost` | Failed | 监督进程已停止，例如主机重启之后。已写出的文件会保留。 |

失败或被取消的运行不能用作父运行。重新启动该阶段会得到一次新的运行。之前已完成的运行不会被修改。

阶段启动之前，平台会重新计算每个父运行中所有已固定文件的哈希。如果有文件缺失或被改动，平台会以冲突拒绝该阶段，下载父运行的文件时也会报告同样的完整性错误。请从经过校验的备份中恢复该文件，或者重新运行父阶段。

## 注册一项研究

研究登记在 `configs/robot_learning/studies.json` 中。[配置参考](research-config.zh-CN.md#已注册的研究)说明了每个字段。一个最小条目如下。

```json
{
  "id": "coin-flip",
  "title": "Two-arm coin flip",
  "description": "Two seeded coins are flipped and their head rates compared.",
  "module": "my_package.coin_flip",
  "needs_gpu": false,
  "phases": [
    {"id": "pilot", "title": "Pilot", "description": "Flip both coins.", "requires": []},
    {"id": "confirm", "title": "Confirmation", "description": "Repeat on a fresh stream.", "requires": ["pilot"]}
  ],
  "parameters": [
    {"name": "seed", "type": "int", "default": 7, "min": 0, "max": 1000000, "doc": "Seed of the flip stream."},
    {"name": "flips", "type": "int", "default": 40, "min": 1, "max": 100000, "unit": "flips", "doc": "Flips per arm."}
  ]
}
```

平台以 `<python> -m <module> --phase <phase> --out <run folder> --request <run folder>/request.json` 启动方案。安装根目录下存在 `.mujoco-venv/bin/python` 时使用该解释器，否则使用网关自身的解释器。本地开发时，可在启动网关前把 `DOZO_STUDY_PYTHON` 设为其他解释器。

`request.json` 包含 `study_id`、`phase`、经过校验并已填入默认值的 `params`、`parents`（从每个前置阶段 ID 到所选父运行绝对目录的映射）以及 `seed_note`。方案把文件写入运行目录。

- `progress.json` 可选，可以随时重写。内容形如 `{"stage": "Development", "done": 12, "total": 64}`。`done` 和 `total` 分别是已完成和计划中的工作单元数。
- 已完成的运行必须有 `report.json`。字段为 `schema_version`（`1`）、`study`、`phase`、`headline`、`summary`、`tables`、`series`、`pins` 和 `limitations`，全部必填。数值必须是有限数。
  - `summary` 的每一行有 `label` 和 `value`，还可以有 `unit`、`ci_low`、`ci_high`、`n` 和 `note`。没有测量到的值用 `null`。请在 `note` 或 `limitations` 中说明区间的置信水平。
  - `tables` 的每一行每列一个单元格。单元格可以是文本、数值、true、false 或 `null`。
  - `series` 中的图表有 `title`、`x_label`、`y_label` 和 `lines`。每条线有 `name` 和 `points`。一个点是 `[x, y]` 或 `[x, y, low, high]`。
  - `pins` 是自由格式的对象，用于记录种子、仿真器版本和配置摘要。`limitations` 是句子列表。
- 运行完成时，运行目录中的其他普通文件会和报告一起固定。文件名使用字母、数字、`.`、`_` 和 `-`。符号链接会被拒绝。

只有报告完整时才以状态 0 退出。非零状态会把运行标记为失败，并保留日志。

## HTTP 接口

所有路由都需要已登录的会话和当前工作区。写操作还需要编辑权限、同源请求、请求头 `X-Workcell-Action: study`，以及放在 `X-Dozo-Study-Config` 中的当前注册表版本。缺少版本返回 HTTP 428，版本过期返回 HTTP 409。

| 路由 | 方法 | 结果 |
| --- | --- | --- |
| `/api/studies/catalog` | GET | 已注册的研究、限制、注册表 `revision`、解释器，以及调用者能否启动运行。 |
| `/api/studies/runs` | GET | 当前工作区的运行，最新的在前。`?study=<id>` 按研究过滤。 |
| `/api/studies/runs` | POST | 启动一个阶段。请求体：`{"study_id", "phase", "params", "parents": {"<phase id>": "<run id>"}, "placement"}`。`placement` 为 `local`（默认）、`auto` 或目录中 `machines` 的机器 ID。返回 HTTP 202 和排队中的运行。 |
| `/api/studies/runs/<run id>` | GET | 运行记录、最新进度、通过校验的报告或校验错误、已固定的文件以及日志末尾。 |
| `/api/studies/runs/<run id>/files/<name>` | GET | 一个已固定的文件（发送第一个字节之前先按摘要校验），或 `log.txt`。 |
| `/api/studies/runs/<run id>/cancel` | POST | 请求取消。该请求没有请求体。 |

## 命令行接口

在研究主机上，`python -m dozo.robot_learning.evaluation.study_cli --root <installation root>` 不经浏览器即可使用同一套准入、监督与封存流程。从命令行启动的运行会出现在 **Studies** 页面，页面上启动的运行也可以在命令行读取。网关的账户与权限检查在这里不生效：能写安装根目录的人就能启动运行。`--workspace`（默认 `local`）选择工作区，`--actor`（默认为登录名）记录在运行上。

| 命令 | 结果 |
| --- | --- |
| `catalog` | 已注册的研究及其阶段、参数和注册表 revision。 |
| `launch <study> <phase> [--param name=value ...] [--parent <phase>=<run id> ...]` | 启动一个阶段。取值按注册表声明的类型转换，例如 `--param flips=40` 以整数发送。输出排队中的运行。 |
| `list [--study <id>]` | 工作区的运行，最新的在前，每行一个 JSON，附最新进度。 |
| `show <run id> [--log]` | 状态、进度、报告标题与摘要、已固定的文件名。`--log` 改为输出日志末尾。 |
| `wait <run id> [--interval <seconds>]` | 阻塞直到运行结束。`completed` 退出码为 0，其余为 1。默认间隔 10 秒。 |
| `cancel <run id>` | 请求取消。 |

示例：`python -m dozo.robot_learning.evaluation.study_cli --root /srv/dozo launch my-study pilot --param seed=7`。
