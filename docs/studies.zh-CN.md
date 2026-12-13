# 运行已注册的研究

一项研究（study）是一段 Python 方案，由 Simulation Computer 按顺序分阶段运行，例如试点、开发和密封阶段。**Studies** 页面用来启动某个阶段、查看进度并显示方案写出的报告。每次运行都会保存参数、父运行、代码版本以及它产生的每个文件的 SHA-256 摘要。下文沿用 DOZO 的英文导航标签。

若发起作业后没有收到确认，可用同一 `request_id` 重试（16–96 个字母、数字、下划线或连字符）。服务端按工作区、发起人和操作区分请求，同键同内容返回同一运行 ID，同键更改内容会产生冲突。工作台在收到确认前保留请求键；确认后再发起会开启新实验。

运行版本记录所用项目源码与配置的内容摘要；安装版另记可用的活动发布回执。配方监管进程记录解释器及已安装的运行环境版本。上层监管进程意外退出后，配方进程组先停止，再释放运行与设备租约。历史 UI bundle 版本在运行详情中单独标注。


新工作区没有预设实验。请在主机上安装自己的研究模块，在 [Studies](/workbench/#studies) 选择 **Register a study**。新表单只有一个空白阶段，没有预设参数。自行定义阶段，仅当模块需要种子时再添加。再次进入页面会优先显示工作区研究。直接链接会打开指定的研究或运行。

## 运行一个阶段并阅读报告

1. 选择工作区，打开 [Studies](/workbench/#studies)。注册了多项研究时，在页眉中选择一项。卡片会说明该研究是否使用研究 GPU。CPU 研究运行时对其进程隐藏 GPU，因此可以和 GPU 作业同时进行。
2. 每张阶段卡片显示该阶段最近一次运行的状态。**Run phase** 打开表单。依赖前置阶段的阶段会保持锁定，直到前置阶段在同一工作区内有一次已完成的运行。
3. 检查参数。每个字段都显示说明、范围、单位和默认值。随机种子是普通参数，平台自身不引入任何随机性。阶段有前置阶段时，选择要基于的运行。表单优先选中已打开且符合条件的运行，或唯一符合条件的运行。若有多个候选且未指定，请手动选择。点击比较表中的运行标识可以直接打开对应报告。也可直接在该列启动后续阶段，将此运行作为父运行。**Pinned** 表示配方报告记录、但本次未直接传入的参数值。CSV 将这些值单独列出，并为每个前置阶段保留一列 **Parent**，记录完整的父运行标识。
4. 选择 **Start run**。页面会打开新运行，并把运行 ID 保留在地址中，因此刷新或重新登录后，该链接仍能打开同一条记录。默认情况下，每个工作区内同一项研究同时只有一次活动运行。其他工作区有各自的额度。
5. 方案运行期间，运行卡片显示方案报告的阶段名称、已完成数和总数，以及运行所在的机器，并链接到 [Compute](/workbench/?view=queue#compute)。有已注册机器接收研究时，表单中的 **Run on** 可选择 Simulation Computer、任意空闲机器或指定机器，见[在已注册的机器上运行研究](compute.zh-CN.md#在已注册的机器上运行研究)。**Cancel run** 会停止方案及其子进程。
6. 已完成的运行显示方案的结论句、带区间和样本数的汇总指标、图表、表格、固定输入和方案声明的局限。**Files** 列出每个已固定文件的大小和摘要。**Log** 显示已收到的最新输出，并提供现有日志的下载链接。远程日志超过 64 MiB 时，请查看各片段长度和[计算节点上的原件位置](compute.zh-CN.md#在已注册的机器上运行研究)。**Provenance** 显示模块、解释器、代码版本和注册表版本。

启动和取消运行需要工作区的编辑权限。查看者可以读取运行、报告和文件。其他工作区的运行不会被列出，也无法打开、下载或用作父运行。

## 排队运行、参数扫描与运行对比

同一运行或参数扫描因响应丢失而重试时，可以沿用相同的 `request_id`。它由 16 到 96 个字母、数字、下划线或短横线组成。沿用该标识并改变输入会触发冲突。如果准备过程在记录所有运行前中断，调度器会取消不完整的批次。检查记录后重新发起扫描。

编辑备注时可以拒绝离开并保留草稿。若其他人抢先保存，服务器会返回 HTTP 409。请复制草稿，取消编辑，再打开最新备注并合并改动。

**排队运行。** 该研究在工作区内已有活动运行时，表单提供 **Queue this run**。运行以 **Waiting** 状态被接纳，参数和父运行随即固定；活动运行结束后它会自动开始。**Cancel run** 会立即结束一个等待中的运行。

**参数扫描。** 在表单中选择 **Sweep**，在任意参数中填入以逗号分隔的取值，例如 `seed` 1, 2, 3 与 `flips` 40, 200。每个组合成为一次普通运行，有各自的参数、父运行、机器、报告和固定文件，最多 `limits.max_sweep_runs`（默认 64）次。**Run on** 可选 **Spread over free machines**（先用能接收运行的已注册机器，再用 Simulation Computer）、Simulation Computer 或指定机器。**Runs at once**（1 到 16）限制同时运行的数量；**Stop the sweep after** 在失败达到指定次数后取消尚未开始的运行（0 表示不提前停止）。扫描卡片按排队顺序列出各运行及其机器和状态，可用 **Pause queue**、**Resume queue**、**Cancel waiting** 和 **Stop all** 控制。扫描中的运行不计入该研究“一次活动运行”的限制。等待中的运行由研究网关启动，因此从命令行发起的扫描只在网关运行时推进。等待中的运行在 [Compute](/workbench/?view=queue#compute) 中显示为排队，机器为 **Not placed yet**。

**运行对比。** 在 **Runs in this workspace** 中勾选二到六次运行后选择 **Compare**。可通过网址重新打开所选运行。参数差异会高亮显示，每次运行保留自己的指标、区间和备注。标题和坐标轴一致的图表叠加展示。仅在报告完整、阶段、研究定义、代码版本、父运行和非种子参数均一致，且种子组合各不相同时，才汇总均值和 95% Student t 区间。请先确认不同种子组合可以视为独立样本。各运行的指标单位必须一致，缺失测量不计入该指标样本数。**Run again** 在当前表单填入原参数和父运行。若所需父运行不可用，请手动选择替代项。**Files** 把该运行的固定文件打包下载，每个文件都先按摘要校验。**Export CSV** 保存逐次测量及单位。启动依赖前序结果的阶段时，表单优先选中当前正在查看且符合要求的父运行。提交前请核对标识和参数。

**备注。** 在运行页面选择 **Notes → Edit**，可保存最多 2000 字符的备注和最多 8 个标签。备注只用于描述运行，不会被固定，也不改变运行的摘要。标签显示在运行列表中。

## 在页面上注册研究

**Registry** 视图列出随版本发布的研究（只读）和本工作区注册的研究。每行显示本工作区的运行次数。勾选 **Only studies with runs in this workspace** 可筛选已有运行的研究。刷新后保留筛选条件，原先浏览的研究仍在列表时会重新定位到该项。打开研究，点 **Workspace runs** 可跳到运行列表。用浏览器后退可返回筛选后的注册表。若链接指向不存在的研究，页面保留原地址并提供返回注册表的入口。编辑者选择 **Register a study**，或在工作区研究上选择 **Edit**，填写 ID、标题、方案模块、说明、是否为 GPU 研究及可选的显存需求、阶段（ID、标题、依赖的前置阶段、说明）和参数（名称、类型、默认值、范围或选项、单位、适用阶段、说明）。

第一个阶段没有前置阶段。后续阶段可在 **Requires** 填写所依赖的前序阶段 ID，用英文逗号分隔。独立阶段留空。参数的 **Phases** 可列出本研究中的阶段 ID，每个只填一次，留空表示适用全部阶段。重命名或删除阶段后，保存前会重新检查引用。

**Check module** 用研究解释器导入该模块，并运行 `python -m <module> --help`，输出中须包含 `--phase`、`--out` 和 `--request`。模块必须已安装在研究主机上；在已注册机器上运行时，模块所在的包会随代码包一起传过去。

**Save revision N** 保存一个新修订版本。每次运行都会固定其被接纳时的修订版本和完整条目，因此修订研究不会改变任何已有运行及其参数的含义。如果在你打开后有人已保存过该研究，保存会被拒绝，请重新加载后再编辑。**Archive** 让研究不再用于新运行，同时保留其修订和运行；**Restore** 恢复它。工作区研究不能使用随版本发布研究的 ID，每个工作区最多有 `limits.max_workspace_studies`（默认 64）个有效研究。工作区研究保存在 `var/dozo/studies/registry/<workspace>.json`，并包含在研究备份中。

## 将 RSI 修订版本用作输入

安装 RSI 组件后，研究参数可以使用类型 `rsi_revision`。它的默认值始终是 `""`，没有范围、选项或单位。取值为当前工作区中某条 line 的修订 ID（`rsi-rev-` 加 32 位十六进制字符）。空值会被拒绝，提示 "Choose a revision for <name>."。准入时，平台把该修订的 artifact 复制到运行文件夹，文件名为 `rsi-revision-<name>.json`，并在运行记录的 `inputs_sha256` 中固定其 SHA-256。运行记录还会增加 `rsi_inputs`，把每个参数名映射到 `{"revision", "sha256", "line"}`，而 `params` 仍保存修订 ID。方案从该文件读取 artifact。如果运行结束前该文件被改动，运行会以 `input_changed` 失败。

使用修订版本的运行只在 Simulation Computer 上执行：`local` 以外的任何放置方式都会被拒绝，提示 "RSI inputs run on the Simulation Computer."。其他工作区的修订版本会被拒绝。参数扫描不能使用修订版本，请逐个启动运行。声明该类型的研究只在已安装 RSI 时才会列出并可启动；否则工作区无法保存这样的研究（"RSI is not installed."）。关闭 RSI 时，随版本发布的注册表仍可正常加载。保存修订版本的 line 见[运行 RSI line](rsi.zh-CN.md)。

## RSI 管理的运行

随版本发布的研究 `rsi-generation` 由 RSI line 启动，不能从 Studies 启动。它的运行与其他运行一样显示在 Studies 页面上，但为只读，并且该研究只在已安装 RSI 时才会列出。通过 HTTP 请求启动它会返回 HTTP 400 "This study is started by RSI."。这类运行也不能在 Studies 中取消或添加备注：取消请求返回 HTTP 400 "Cancel the RSI line instead."，备注请求返回 HTTP 400 "This run is managed by RSI."。请改为取消或暂停它所属的 line（见[运行 RSI line](rsi.zh-CN.md)）。这类运行记录带有 `owner`（`{"kind": "rsi", "line", "cap"}`）和 `inputs_sha256`，后者记录 RSI 放入运行文件夹的输入文件，这些文件在准入时即被固定。带有 owner 的运行不计入 `limits.max_active_runs_per_study`，RSI 会限制每个工作区中同时活跃的 RSI 运行数。

## 运行如何结束

| 结果 | 状态 | 含义 |
| --- | --- | --- |
| `completed` | Completed | 方案以状态 0 退出，报告通过校验。它的文件已固定。 |
| `cancelled` | Cancelled | 操作员取消了运行。已写出的文件会保留，但不会固定。 |
| `exit_code` | Failed | 方案以非零状态退出。退出状态和日志会保留。 |
| `invalid_report` | Failed | 方案以状态 0 退出，但没有写报告，或者报告格式错误。页面在报告位置显示原因。 |
| `timeout` | Failed | 运行达到了 `limits.run_timeout_s`。 |
| `supervisor_lost` | Failed | 监督进程已停止，例如主机重启之后。已写出的文件会保留。 |
| `input_changed` | Failed | Studies 会在本地执行前和验收结果时核对每个已固定的输入文件。文件缺失、被替换或内容不符时，方案不会启动，或运行结果不会被接受。 |

仍处于 **Waiting** 的运行尚未开始，还没有结果。失败或被取消的运行不能用作父运行。重新启动该阶段会得到一次新的运行。之前已完成的运行不会被修改。

阶段启动之前，平台会重新计算每个父运行中所有已固定文件的哈希。如果有文件缺失或被改动，平台会以冲突拒绝该阶段，下载父运行的文件时也会报告同样的完整性错误。请从经过校验的备份中恢复该文件，或者重新运行父阶段。

## 准备工作区研究定义

在空白的新建表单中选择 **Load study JSON**，读取不超过 4 MiB 的本地 JSON 文件，可以是单项定义或含有 `{"studies":[...]}` 的文件。选择一项，点击 **Use draft**。核对模块和参数后，点击 **Save revision 1**。文件留在浏览器中，保存时只向当前工作区登记所选定义。个人研究不要写入发布目录。升级后，即使定义已移除，仍可从 **Runs from unlisted studies** 查看旧报告。

[配置参考](research-config.zh-CN.md#已注册的研究)说明了各字段。下例要求先安装自己的研究模块。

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
  - `series` 中的图表有 `title`、`x_label`、`y_label` 和 `lines`。每条线有 `name` 和 `points`。一个点是 `[x, y]` 或 `[x, y, low, high]`。 只有连续的点都提供有效上下界时才显示阴影带，单点区间用竖线表示。展开 **Values and intervals** 可查看原始值。点击读数可隐藏或恢复曲线，点击 **SVG** 可保存当前可见的曲线。
  - `pins` 是自由格式的对象，用于记录种子、仿真器版本和配置摘要。`limitations` 是句子列表。
- 运行完成时，运行目录中的其他普通文件会和报告一起固定。文件名使用字母、数字、`.`、`_` 和 `-`。符号链接会被拒绝。

只有报告完整时才以状态 0 退出。非零状态会把运行标记为失败，并保留日志。

## HTTP 接口

所有路由都需要已登录的会话和当前工作区。发送文件或压缩包前，网关会再次核对账号、工作区和读取权限。如果准备下载期间权限发生变化，请刷新页面后重试。写操作还需要编辑权限、同源请求、请求头 `X-Workcell-Action: study`，以及放在 `X-Dozo-Study-Config` 中的当前目录版本。目录版本涵盖随版本发布的注册表和本工作区的研究，因此保存或归档工作区研究后会改变。缺少版本返回 HTTP 428，版本过期返回 HTTP 409。

| 路由 | 方法 | 结果 |
| --- | --- | --- |
| `/api/studies/catalog` | GET | 随版本发布和工作区注册的研究（各带 `source`，工作区研究另带 `revision`）、限制、目录 `revision`、解释器、已注册机器，以及调用者能否启动运行。 |
| `/api/studies/registry` | GET | 工作区注册的研究及其修订，以及随版本发布研究的 ID。 |
| `/api/studies/registry` | POST | `{"action": "save", "study", "base_revision"}` 保存修订（新研究的 `base_revision` 为 null），`{"action": "archive", "id", "archived", "base_revision"}` 归档或恢复，`{"action": "check", "module"}` 检查模块。 |
| `/api/studies/runs` | GET | 当前工作区的运行，最新的在前。`?study=<id>` 按研究过滤。 |
| `/api/studies/runs` | POST | 启动一个阶段。请求体：`{"study_id", "phase", "params", "parents": {"<phase id>": "<run id>"}, "placement"}`。`placement` 为 `local`（默认）、`auto`、`spread` 或目录中 `machines` 的机器 ID。带 `"queue": true` 时，无法立即开始的运行会等待。返回 HTTP 202 和该运行。 |
| `/api/studies/sweeps` | GET | 工作区的参数扫描及其运行，最新的在前。`?study=<id>` 按研究过滤。 |
| `/api/studies/sweeps` | POST | 发起参数扫描。请求体：运行的字段，加上 `"vary": {"<parameter>": [values]}`、`"max_parallel"` 和 `"stop_after_failures"`。返回 HTTP 202 和该扫描。 |
| `/api/studies/sweeps/<sweep id>/<action>` | POST | `pause`、`resume`、`cancel`（取消尚未开始的运行）或 `stop`（同时取消正在运行的）。无请求体。 |
| `/api/studies/runs/<run id>` | GET | 运行记录、最新进度、通过校验的报告或校验错误、已固定的文件以及日志末尾。 |
| `/api/studies/runs/<run id>/files/<name>` | GET | 一个已固定的文件（发送第一个字节之前先按摘要校验），或 `log.txt`。 |
| `/api/studies/runs/<run id>/cancel` | POST | 请求取消。该请求没有请求体。 |
| `/api/studies/runs/<run id>/notes` | POST | `note`、`tags` 和可选的 `base_revision`（新备注为 0）：最多 2000 字符的备注和最多 8 个标签。 |
| `/api/studies/runs/<run id>/archive.zip` | GET | 该运行的全部固定文件打包为一个压缩包，每个文件先按摘要校验。 |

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
