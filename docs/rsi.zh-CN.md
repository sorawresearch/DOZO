# 运行 RSI line

RSI（递归自我改进）在一代又一代中改进同一个 artifact，例如监督器的规则表。一条 **line** 保存该 artifact 的各个修订版本以及启动时的设置。每一代中，line 的当前修订版本（incumbent）处理一组开发失败案例，credit 规则找出导致失误的规则，proposer 修改 artifact，gate 在成对的开发检查上比较候选版本与 incumbent。gate 决定提升（promote）、拒绝（reject）或跳过（skip）候选版本。每一代都作为受管研究 `rsi-generation` 的一次普通运行执行，因此会连同报告和固定文件显示在 **Studies** 页面上。**RSI** 页面用来启动 line、跟踪进度并记录编辑者的决定。下文沿用 DOZO 的英文导航标签。

每个修订版本、每代记录和每次审批都只写一次并永久保留。提升或回滚会新增一个修订版本，从不改写已有版本。line 固定其 plug-in 条目、所有已补全默认值的设置、随机种子和 stream key，因此同样的输入在任何安装上都会重放出同样的各代。line ID 的形式为 `rsi-line-` 加 32 位十六进制字符，修订 ID 为 `rsi-rev-` 加 32 位十六进制字符。记录保存在 `var/dozo/rsi/<workspace>/<line id>/` 下，并包含在研究备份中。

## 启用组件

RSI 是需要显式启用的研究组件。它不包含在 `full` 中，只有在 `--research-components` 中写出 `rsi` 时才会安装，见[构建、测试和发布](project-operations.zh-CN.md#构建测试和发布)。**Settings → Components** 显示 RSI 为 Installed 或 Not installed。配置文件 `configs/robot_learning/rsi.json` 保存限制、line 默认值、plug-in 条目和 gate 默认值，各字段见 [RSI 配置](research-config.zh-CN.md#rsi)。

组件关闭时：

- **RSI** 导航入口不存在，[RSI](/workbench/#rsi) 显示未找到页面；
- 所有 `/api/rsi/` 路由返回 HTTP 404；
- Studies 目录中不显示 `rsi-generation` 研究，声明了 `rsi_revision` 参数的工作区研究也会从目录中消失，并且无法保存；
- 网关不启动 RSI 驱动程序，`python -m dozo.robot_learning.rsi.cli` 以状态 2 退出。

`var/dozo/rsi/` 下的记录保留在磁盘和研究备份中。重新启用组件后它们会重新出现，期间已完成的代运行也会在那时被记录。

## 启动 line

1. 选择工作区，打开 [RSI](/workbench/#rsi)。**Lines in this workspace** 列出所有 line，包括已结束的 line。
2. 选择 **New line**。在 **What to improve** 中选择插件后才会显示相应设置，默认不预选插件。填写最多 120 个字符的 **Title**。
3. 检查 **What to improve** 中该 plug-in 的参数。每个参数都显示范围或选项、单位、默认值和说明。内置的 **Example rule table** 只有一个参数 `difficulty`。
4. 在 **How each generation improves it** 中，从 plug-in 提供的卡片里选择 **Credit rule**、**Proposer** 和 **Gate**。每个 gate 值都标出默认值，或标为 **Required: no default**。
   - Credit 规则。`outcome` 把一个案例中查询过的每条规则都记一次，部署的纠正未成功时记为一次失败。`forecast_miss` 在某个读数落在查询过该规则的决策所承诺的预测区间之外时记该规则一次。`random` 随机选择一条可修改的规则。分数相同时按 artifact 的审查优先级决定。
   - Proposer。`single_rule` 修改 credit 选出的那条规则。在 `paired_sequential` 下，它选择 plug-in 的 predictor 在已存案例上评分最高的选项；否则随机抽取选项。`search` 用 predictor 为语法能到达的每个 artifact 评分，当最佳候选的预测增益达到 `min_predicted_gain` 时提交它。搜索最多允许 65,535 种组合。每条规则都有保持不变的选项，全部不变的组合不计入上限。超出上限会在评分前停止，请缩小语法范围或改用 `single_rule`。只对排名前 `shortlist` 的候选做全库评分，同分时优先保留先枚举的修改。
   - Gate。`paired_fixed` 运行 `promotion_cases` 次成对开发检查，当候选版本的验证通过率比 incumbent 高出至少 `gain_margin`，且从通过变为失败的健康起始不超过 `healthy_loss_tolerance` 时提升候选版本。这两个值没有默认值，必须填写。`paired_sequential` 需要 predictor。它逐个加入成对检查，在 `accept` 处提升、在 `reject` 处拒绝；检查用完时按 `final_accept` 提升。最后一代会用完整评估集按 `final_accept` 判定。在此前各代中，提前停止的提升是临时的（provisional），下一代若发现它优于父版本的概率降到 `rollback` 或更低，就会回滚。若调整改变了 incumbent，后续测量属于新的版本，原版本尚未执行的临时回滚检查随即结束。预测增益低于 `min_signal` 个先验标准差的候选版本会被跳过，不做检查。
5. 在 **Who keeps the result** 中选择 **Approval** 模式。选择 **An editor approves** 时，提升或自动回滚在改变当前修订版本之前要等待编辑者批准。选择 **Automatic** 时，gate 的决定立即生效。
6. 在 **Length and replay** 中填写 **Generations**（1 到 `limits.max_generations`，表单默认 8）、**Seed** 和 **Stream key**（默认 `line_defaults.stream_key`）。同样的种子和 stream key 会重放同一条 line。
7. 查看表单旁的 **This line** 面板。它按一代的执行顺序复述各项选择，并列出仍为空的必填 gate 值。选择 **Start line**。页面打开新的 line，并把其 ID 保留在地址中（`?line=<id>#rsi`），因此刷新或重新登录后，该链接仍能打开它。

line 会固定 plug-in 条目的摘要、配置版本和所有设置。案例数量 `ledger_cases`、`promotion_cases`、`library_cases`、`shortlist_cases`、`shortlist` 和 `min_predicted_gain` 取配置中的 `line_defaults`；HTTP 客户端可以在限制范围内设置它们。每个工作区最多有 `limits.max_lines_per_workspace`（默认 32）条尚未结束的 line，超出时新建请求会因冲突被拒绝。同一工作区最多有 `limits.max_active_lines_per_workspace`（默认 4）条 line 同时运行一代，其余的代运行会等待。若创建请求没有收到确认，可以用同一 `request_id` 重试，与 Studies 相同。

## 查看 line

页面顶部是 **Needs an editor**：每条等待审批、已暂停或已失败的 line 各有一张卡片，并附处理它的链接。四个统计块分别显示正在运行的代运行数与 `limits.max_active_lines_per_workspace` 的对比、等待编辑者的 line 数、已记录的代数和保留下来的提升数。

**Lines in this workspace** 可筛选为 All、Active、Needs an editor 或 Ended。每行显示 line 的 **Title** 和 plug-in、**State** 及其详情（待审批的提升、暂停或失败的原因）、**Generations**（每个计划代一个标记的轨道，以及已完成代数与计划代数）、**Current revision** 及其类型、**Last decision**（最近记录的一代的 gate 结果，不论编辑者如何裁定）和 **Updated**（最近更新时间）。轨道上的标记表示该代被提升或批准、被拒绝、无变化、已回滚、等待编辑者、正在运行或失败。记录无法读取的 line 仍留在列表中，显示为 **Unreadable** 并给出原因，其他 line 不受影响。

打开一条 line 可以看到：

- 页眉：状态、暂停或失败时的原因、plug-in、审批模式、credit 规则、proposer 和 gate，以及编辑者可执行的操作；面包屑中的 **RSI** 返回列表；
- **Evolution**：line 的演化树（见下文），以及代数计数和已消耗的目标执行次数；
- 有一代在等待编辑者时，显示待审批卡片。卡片显示相对当前修订版本的改动、预测增益、候选版本与 incumbent 的成对检查，以及 gate 概率与阈值的对比，或差值与 `gain_margin` 的对比；
- 活动的代运行及其进度，以及到 Studies 中该运行的链接；
- **Current revision**：按审查优先级列出其规则，并标出待审批将修改的规则；
- **Gain per generation**：每个候选版本实测的成对增益，以及 proposer 的预测及其 95% 区间；旁边是各决定的计数、目标执行次数和平均预测残差；
- **Generations**：每代一行，包括运行、候选版本及其修改的规则、预测增益及其 95% 区间、实测的成对结果（候选版本与 incumbent 验证通过率之差，并附计数）、gate 概率、消耗的目标执行次数、**Decision**（Promote、Reject、Skip、Roll back 或 No candidate；提前停止的提升会标注 provisional）和 **Verdict**（Automatic、Approved、Declined、Replaced by a rollback 或 Awaiting approval）；
- plug-in 有 predictor 时，显示各代预测与实测部署成功率的校准图，以及平均预测残差； 悬停可查看该代实测值和预测值。校准曲线的断点表示没有读数，增益图零轴上的短横线表示实测增益为零。
- **Credit**：最近一次已完成的代之后的 credit 表，每条规则一行，分数从高到低；
- **Lineage**：从新到旧，每个修订版本显示类型（Initial、Promoted、Approved、Rolled back 或 Adjusted after a rejection）、代数、父版本、它恢复的版本、下载链接和 **Roll back to this revision**。当前修订版本标有 **Current**；
- **Settings** 列出所有固定的值、plug-in 和配置摘要以及 line ID；**History** 列出每次状态变化及其操作者和时间。

Studies 的 credit 预览最多显示 2,000 行，行数据上限为 2 MiB。超长规则 ID 会缩短至 400 个字符以内，并附带摘要后缀。完整的原始 ID 和分数保存在 `decision.json` 中。

**演化树。** 主干从初始修订版本开始，从左到右依次经过每一代之后 line 保留的修订版本。每一代的候选版本从主干分出：被提升的候选版本并入主干，被拒绝、被否决或被跳过的候选版本止于主干上方。主干下方的扇形显示 proposer 用 predictor 评分过、但没有提交的其他修改，按评分从高到低排列，每代最多八个：`search` 短名单中的其余修改，或 `single_rule` 所选规则的其他选项。没有候选版本的一代，扇形中是评分低于 `min_predicted_gain` 的修改。回滚以一条弧线回到它恢复的修订版本。等待编辑者或正在运行的一代画在主干末端。把鼠标悬停在节点上或聚焦节点，可以看到它的修订版本、改动、预测、成对结果和裁定；评分过的修改显示其改动、预测，以及相对于被选中修改的排名。选择节点（或按 Enter 或空格）会追踪它从初始修订版本开始的路径，并在 **Generations** 中标出对应行；再次选择则清除追踪。图中只画出已记录的代，计划中其余的代只显示数量。不用 predictor、随机抽取选项的 proposer 不做评分，因此这样的代没有扇形。

启动 line 和执行任何操作都需要工作区的编辑权限。查看者可以读取 line、各代记录和历史，并下载修订版本。其他工作区的 line 不会被列出，也无法打开、下载或修改。

## line 状态

| 状态 | 含义 | 编辑者操作 |
| --- | --- | --- |
| `running` | 驱动程序接纳下一代运行，并记录每次已结束的运行。 | **Pause**、**Cancel** |
| `awaiting_approval` | 编辑者审批模式：某一代提出了提升或回滚。编辑者答复之前不会运行新的一代。 | **Approve**、**Decline**、**Pause**、**Cancel**、**Roll back to this revision** |
| `paused` | 编辑者暂停了 line，回滚结束了待审批，或代码发生变化（`code_changed`）。暂停时仍在进行的代运行照常记录；不会接纳新的一代。 | **Resume**、**Cancel**、**Roll back to this revision** |
| `failed` | 代运行失败或被取消，或驱动程序无法接纳或记录一代。页面显示原因。 | **Retry**、**Cancel**、**Roll back to this revision** |
| `completed` | line 已记录最后一代，最后一次待审批也已答复。 | 无 |
| `cancelled` | 编辑者取消了 line。其活动的代运行也已取消。 | 无 |

```text
running            --generation recorded----------> running, or completed after the last generation
paused with a run  --generation recorded----------> paused, with the approval pending when it awaits an editor
running            --promote or rollback, editor--> awaiting_approval
awaiting_approval  --approve or decline-----------> running, or completed after the last generation
running            --pause------------------------> paused
awaiting_approval  --pause------------------------> paused, approval still pending
paused             --resume-----------------------> running, or awaiting_approval with a pending approval
running, paused    --code changed-----------------> paused (code_changed)
running, paused    --run failed or cancelled------> failed
failed             --retry------------------------> running (same input, new run)
paused, failed     --rollback---------------------> same state, new current revision
awaiting_approval  --rollback---------------------> paused, pending approval cleared
any but completed or cancelled --cancel-----------> cancelled
```

当前状态不允许的操作会被拒绝，提示 "A line that is <state> cannot <action>."。每个操作都带有编辑者读取到的 line 版本号 `n`；如果 line 在此期间发生了变化，操作会被拒绝，页面提供 **Reload**。暂停不会停止已在运行的代运行。line 在暂停期间记录该运行的结果，并在 **Resume** 之前不接纳任何新的一代。需要编辑者答复的结果会保持待审批，直到 **Resume**；line 暂停期间失败的运行会使 line 变为 Failed，原因为该运行的结果。

## 批准、拒绝与回滚

**编辑者审批模式。** gate 提升候选版本时，line 变为 Awaiting approval，卡片显示候选版本的摘要、修改的规则、预测增益、gate 概率和成对结果。**Approve** 把候选版本设为当前修订版本（类型 Approved）。**Decline** 保留当前修订版本，并把该修改记为已拒绝；下一代可能通过 plug-in 的 `after_reject` 调整 incumbent，并新增一个 Adjusted 修订版本。临时提升未通过回滚检查时，这一代以 Roll back 决定停止，不再提出候选版本。此时 **Approve** 以新的 Rolled back 修订版本恢复父版本，**Decline** 保留当前修订版本。每次答复只写一次，保存在 `approvals/<g>.json`；若另一位编辑者已先答复，操作会因冲突被拒绝。在等待审批时被暂停的 line 会保留待审批，**Resume** 后回到 Awaiting approval。例外是暂停期间的回滚：回滚会丢弃待审批，之后 **Resume** 进入 Running。

记录待审批决定时，驱动程序会固定已评分候选版本或回滚目标的 SHA-256。**Approve** 会核对即将应用的文件内容。若文件已变更，审批不会写入答复，也不会改变当前修订版本。请从已核验的备份恢复原文件后重试。对于 line 中缺少摘要的旧记录，审批会核验原始 Studies 运行。若无法取得这些证据，可选择 **Decline** 或回滚到已有的修订版本。

若 `decision.json` 缺失或无法读取，已获取 line 最新状态的编辑者仍可对尚未答复的提案选择 **Decline**。继续下一代前，请先恢复原始决策文件。若中断前审批已写入回执，重试时仍会保留原始审批人。若已批准的文件无法核验，可选择 **Keep current revision and pause**，将当前版本记为一次回滚，暂停该 line 并保留原始回执。

**自动模式。** 记录一代时，提升立即生效。回滚检查未通过时恢复父版本，并在同一代中提出并检查新的候选版本。

**Roll back to this revision。** 当 line 处于 Paused、Awaiting approval 或 Failed，且没有活动的代运行时，编辑者可以把该 line 的某个较早修订版本重新设为当前版本。等待审批的 line、失败的 line 以及因 `code_changed` 暂停的 line 都没有活动运行。在一代进行中被暂停的 line 会保留其运行，直到该运行结束；line 在暂停期间记录其结果，此后即可回滚。回滚会写入一个类型为 Rolled back 的新修订版本，并注明它恢复的版本，因此历史得以保留。下一代会重置 ledger、已拒绝的修改和临时状态，但保留案例库，因为已存的案例是关于环境的证据，而不是关于处理它们的 artifact 的证据。回滚算作当前这一代的一次新尝试，因此下一代是使用新 incumbent 的新运行。回滚之后：

- Paused 的 line 保持 Paused，直到 **Resume**；
- Failed 的 line 保持 Failed，直到 **Retry**；
- 原为 Awaiting approval 的 line 变为 Paused。待审批被清除，该代的裁定显示为 Replaced by a rollback，由编辑者恢复该 line。

只能恢复该 line 历史上的修订版本。由被取代的代运行写入的修订版本（见下文）会被拒绝，提示 "That revision is not on this line."。

## 代码变化与发布

**代码变化。** line 在创建时固定其 plug-in 条目的摘要，并在每次接纳一代时固定所执行源码和配置的代码版本。在下一次接纳之前，驱动程序把两者与当前值比较。只要有一项变化，line 就以原因 `code_changed` 暂停，而不会在其他代码上继续运行；它不会失败。若 Studies 因运行期间源码变化而以 `code_changed` 结束某次代运行，line 也会这样暂停，下一次接纳是一次新运行。**Resume** 接受新代码：它用当前的 plug-in 条目检查 line 的设置，固定新的摘要和代码版本，然后继续。历史中会记录这一边界。如果该 plug-in 已不再注册，或其参数不再接受 line 的设置，**Resume** 会被拒绝，line 保持暂停。请恢复该条目或取消 line。

**发布。** 运行 `python3 scripts/deploy_project.py simulation --preflight --root /srv/dozo --user dozo` 查看 `pending_work`。示例中的 `--root`、`--user` 以及按需指定的 `--ssh-host` 应与实际部署命令保持一致。若其中提示执行 RSI 排空操作，请在研究主机上执行以下命令，并将 `/srv/dozo` 换成实际安装根目录。

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" drain
```

命令会等到所有正在接纳的任务写入 Studies 后再创建 `var/dozo/rsi/drain.json`。各条 line 可以完成当前这一代，编辑者仍可暂停、恢复和审批。请重新运行预检，等活动运行全部结束后再发布。**网关重启会清除排空标记。** 若准备期间网关重启，请再次执行 `drain` 并重新预检。若发布改变了代码版本，各条运行中的 line 会在下一代之前以 `code_changed` 暂停，直到编辑者恢复。若接纳过程意外中断，驱动程序在排空期间也能将已发布的运行重新关联到原 line。编辑者可从该 line 取消运行，无须重新开放接纳。

若要取消发布准备并重新接纳新的一代，请在研究主机上执行以下命令。

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" undrain
```

## Studies 中的代运行

每一代都是随版本发布的研究 `rsi-generation` 在阶段 `generation` 的一次运行，参数为 `line`、`generation` 和 `input_sha256`。驱动程序在 Simulation Computer 上接纳它，其 `owner` 指明所属 line，并在运行开始前把输入写入运行文件夹，在那里固定：

- `input.json`（`dozo.rsi.input.v1`）：line、工作区、代数、种子、stream key、plug-in 条目及其摘要、循环设置，以及下列文件的摘要；
- `incumbent.json`：当前 artifact，从第二代开始提供；
- `carried.json`：上一代传下来的状态，包括案例库、credit ledger、预测残差、临时提升、已拒绝的修改和待定决定；
- `previous-decision.json`：上一代的决定。

方案在导入 plug-in 之前检查每个摘要，然后运行这一代，写出 `decision.json`、`next-carried.json`、`cases.jsonl`，存在时还写出 artifact 文件 `initial.json`、`candidate.json`、`adjusted.json` 或 `rollback.json`，以及一份 Studies 报告，内容包括结论句、验证通过率、部署成功率、credit 表和 gate 表以及局限。可从 line 的 **Generations** 表打开该运行。它在 Studies 中为只读，见 [RSI 管理的运行](studies.zh-CN.md#rsi-管理的运行)。

运行的请求 ID 由 line、代数和尝试次数派生，因此驱动程序若在接纳运行与记录运行之间重启，会找回同一次运行，而不会再启动第二次。运行完成后，驱动程序先检查其固定摘要、incumbent 以及它所涉及的每个修订版本，全部通过后才写入任何内容，再把记录复制到该 line 的存储中。

启动下一代前，驱动程序会用 line 历史中保存的输出摘要核对 `carried.json` 和 `decision.json`。旧记录需从原始 Studies 运行记录中获取摘要。若记录缺失或发生变更，请从已核验的备份恢复后重试。手动回滚允许缺少上一代的决策文件。

| `var/dozo/rsi/<workspace>/<line id>/` 下的路径 | 写入方式 | 内容 |
| --- | --- | --- |
| `line.json` | 在 `line.lock` 下原子替换。每次写入时其版本号 `n` 加一。 | 设置、状态、原因、当前修订版本及其摘要、代数计数、活动运行、待审批、尝试次数和历史。 |
| `revisions/<revision id>.json` | 只写一次，只读 | artifact 及其 SHA-256、父版本、代数、类型（`initial`、`promote`、`approve`、`rollback` 或 `adjust`）、决定，回滚时还有 `restored`。 |
| `generations/<g>/` | line 所记录结果的那次运行的只写一次文件 | `run.json`（运行 ID）、`input.json`、`decision.json`、`carried.json`、`cases.jsonl` 以及 artifact 文件。 |
| `generations/<g>.superseded-<run id>/` | 移到一旁，从不删除 | 第 `g` 代中一次较早、未被 line 记录的运行的记录。 |
| `approvals/<g>.json` | 只写一次 | `approve` 或 `decline`、操作者和时间。 |

运行失败或被取消时，line 变为 Failed，原因为该运行的结果，例如 `exit_code` 或 `timeout`（见[运行如何结束](studies.zh-CN.md#运行如何结束)）。记录与其摘要不符时，驱动程序以 `integrity` 使 line 失败；无法接纳下一次运行时为 `admission`；记录过程中出现其他错误时为 `driver`；历史条目中带有错误信息。**Retry** 接纳同一代的一次新运行。其输入由 line 重新生成，因此除非期间发生了回滚或接受了代码变化，字节内容完全相同。

如果记录中途停止，而 line 之后在重试或回滚后记录了同一代的另一次运行，较早那次运行的文件夹会被移到 `generations/<g>.superseded-<run id>/`。不会删除任何内容。那次运行写入的修订版本仍可下载，并标为 **Superseded**，但它们不在该 line 的历史上，不能被恢复，页面上也不能选作研究输入。

## 将修订版本用作研究输入

研究运行可以固定其工作区中任意 line 的修订版本。声明一个类型为 `rsi_revision` 的参数后，Studies 启动表单会提供一个选择器，按每条可读取的 line 列出其历史上的修订版本，当前修订版本排在最前；被取代的修订版本不会出现。平台把 artifact 复制到运行文件夹并固定其摘要，因此对某个修订版本的密封评测可以作为普通研究运行。文件名、仅在 Simulation Computer 上运行、参数扫描以及各种拒绝情况见[将 RSI 修订版本用作输入](studies.zh-CN.md#将-rsi-修订版本用作输入)。若要在 DOZO 之外保存某个修订版本，可从 line 的 **Lineage** 列表下载；文件在发送前会按其 SHA-256 校验。

## HTTP 接口

所有路由都需要已登录的会话和活动工作区。组件关闭时，所有 `/api/rsi/` 路由返回 HTTP 404 `{"error": "Unknown research route."}`。写操作是 `POST` 请求，还需要编辑权限、同源请求、请求头 `X-Workcell-Action: rsi`，以及放在 `X-Dozo-RSI-Config` 中的目录 `revision`。缺少目录版本时返回 HTTP 428，版本过期时返回 HTTP 409。对 line 的操作还需在请求体中以 `base_revision` 提供 line 的 `n`：缺少时返回 428，过期时返回 409。错误格式为 `{"error": message}`：400 表示请求无效或 line 当前状态不允许该操作，403 表示查看者或跨源请求，404 表示本工作区没有地址中的该 line 或修订版本（回滚请求体指定了该 line 没有的修订版本时返回 400 "Choose a revision of this line."），409 表示版本过期、同一请求 ID 搭配了不同内容、工作区已满或记录与其摘要不符，503 表示存储不可用。

| 路由 | 方法 | 结果 |
| --- | --- | --- |
| `/api/rsi/catalog` | GET | `revision`（作为 `X-Dozo-RSI-Config` 发送）、`workspace`、`can_edit`、`plugins`（配置中的条目及其参数、credit 规则、proposer 和 gate）、`gate_defaults`、`line_defaults` 和 `limits`。 |
| `/api/rsi/lines` | GET | `{"lines": [row]}`，从新到旧，包括已结束的 line。 |
| `/api/rsi/lines` | POST | 创建并启动一条 line。请求体：`plugin`、`title`、`credit`、`proposer`、`gate`、`approval`（`auto` 或 `editor`）、`generations`、`seed`，可选 `params`、`gate_params`、`request_id` 以及 `line_defaults` 字段 `stream_key`、`ledger_cases`、`promotion_cases`、`library_cases`、`shortlist_cases`、`shortlist` 和 `min_predicted_gain`。返回 HTTP 202 和该行。 |
| `/api/rsi/lines/<line id>` | GET | `line`（存储的记录，含 `settings`、`history`、`attempts` 和 `next_verdict`）、`revisions`、`generations`、`active_run`、`pending`、`credit`、`gains` 和 `calibration`。 |
| `/api/rsi/lines/<line id>/<action>` | POST | `pause`、`resume`、`cancel`、`approve`、`decline` 或 `retry`，请求体为 `{"base_revision"}`；`rollback` 的请求体为 `{"base_revision", "revision"}`。返回 HTTP 200 和保存后的行。 |
| `/api/rsi/lines/<line id>/revisions/<revision id>.json` | GET | 该修订版本的规范化 artifact JSON，以下载方式返回，发送第一个字节前按其 SHA-256 校验。`HEAD` 只返回响应头。 |

每一行包含 `id`、`title`、`plugin`、`state`、`reason`、`generation`（已完成代数）、`generations`（计划代数）、`approval`、`current`、`current_sha256`、`pending`（null 或 `{"generation", "kind", "sha256"}`，kind 为 `promote` 或 `rollback`）、`active_run`、`n`、`created_by`、`created_at`、`updated_at`、`last_decision`、`revisions`（`{"id", "kind", "generation", "sha256", "superseded"}`）和 `integrity_error`。

- `last_decision` 是 line 最近记录的一代结果 `{"generation", "outcome"}`，不论编辑者如何裁定；在第一个结果之前为 null。结果为 `promote`、`reject`、`skip`、`rollback` 或 `none`。
- `integrity_error` 为 null，或者是记录无法读取的 line 的错误信息。这样的行仍留在列表中，`revisions` 为空；若 `line.json` 本身无法读取，其他字段为 null，并排在最后。其详情返回 HTTP 409。
- 详情中的 `revisions` 从旧到新排列。无法从当前修订版本经由 `parent` 和 `restored` 链接到达的修订版本，其 `superseded` 为 true。
- `generations` 的每一项包含 `generation`、`run`（该文件夹 `run.json` 中记录的运行）、`run_state`（其 Studies 状态，记录已不存在时为 null）、`completed`、`verdict`、`decision`（去掉 `schema`、`replay` 和 `credit` 的决定记录 `dozo.rsi.decision.v1`）和 `approval`。决定记录中的 `considered` 按评分从高到低列出 proposer 在整个案例库上评分过的每个修改，格式为 `{changed, predicted_gain, standard_error}`；被选中的修改是 `changed` 与 `proposal.changed` 相同的那一项。该字段出现之前记录的决定没有 `considered`。line 记录了该运行的结果后，`completed` 为 true。`verdict` 是确定该结果的裁定：`auto`（自动模式，或无需编辑者的结果）、`approve`、`decline`、`manual`（被回滚取代），在等待编辑者或尚未完成时为 null。
- `pending.sha256` 是等待裁定的 artifact 的摘要。`credit` 是最新的 credit 表，分数从高到低。`gains` 列出每个提案的预测增益、其区间和实测增益。`calibration` 保存每代预测与实测的部署成功率，以及迄今为止的预测残差。

代运行就是 Studies 运行，可通过 `/api/studies/runs/<run id>` 读取。

## 命令行接口

在研究主机上，请使用下例中的安装版解释器和运行时路径，在没有网关的情况下推进 line。能写入安装根目录的人可直接推进 line。组件未安装在该根目录上时，每个命令都以状态 2 退出。

| 命令 | 结果 |
| --- | --- |
| `step` | 执行一次驱动程序步骤：记录已结束的代运行，把 line 推进到下一状态并接纳下一代，然后启动有空位的、正在等待的 RSI 代运行。每个事件输出一行。其他研究的等待运行留给网关处理。 |
| `drain` | 写入 `var/dozo/rsi/drain.json`。在 `undrain` 或下一次网关启动之前，不接纳新的一代。 |
| `undrain` | 删除该标记。 |
| `list [--workspace <id>]` | 每条 line 输出一个 JSON 对象，从新到旧，包含 `id`、`workspace`、`title`、`state`、`reason`、`generation`、`current`、`active_run`、`pending` 和 `generations`。不带 `--workspace` 时列出所有工作区。 |

例如，以下命令列出 `local` 工作区的各条 line。

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" list --workspace local
```

## 编写 plug-in

plug-in 让 RSI 支持一种新的 artifact。站点插件目录中的条目指明 improver 模块，并声明其 credit 规则、proposer、gate、predictor、GPU 需求和参数（见 [RSI 配置](research-config.zh-CN.md#rsi)）。网关只读取该条目，只有该代的研究进程才会导入模块。请把 plug-in 放在 `dozo/robot_learning/` 下其所属方向的目录中。内置的[示例 plug-in](../dozo/robot_learning/rsi/example) 是完整示例。

**improver 模块**即条目中的 `module`。

| 名称 | 约定 |
| --- | --- |
| `ARTIFACT_KIND` | 非空字符串，与条目的 `artifact_kind` 相同，例如 `"rule_table_v1"`。artifact 是一个 JSON 对象，其摘要是规范化 JSON 的 SHA-256。 |
| `initial(params)` | line 的第一个 artifact。`params` 是 line 的 plug-in 参数。 |
| `grammar(artifact)` | `{rule: [options]}`：每条规则可替换的选项。 |
| `apply(artifact, rule, option)` | 把一条规则设为 `option` 后得到的新 artifact。不修改输入。 |
| `environment(params, streams)` | 环境的 improver 侧（见下文）。 |
| `predictor(params)` | predictor（见下文）或 `None`。`search` 和 `paired_sequential` 需要 predictor。 |
| `CREDIT` | plug-in 支持的 credit 规则组成的元组。 |
| `PROPOSERS` | 它支持的 proposer 组成的元组，取自 `single_rule` 和 `search`。 |
| `EVALUATOR` | 独立的 evaluator 模块的点分路径，位于 `dozo.robot_learning.` 下。 |
| `after_reject(incumbent, candidate)` | 可选。拒绝后调整过的 incumbent，或 `None`。它会成为一个类型为 `adjust` 的修订版本。 |
| `label(artifact)`、`priority(artifact)` | 可选。简短名称，以及在 credit 分数相同时决定先后的规则审查顺序。没有 `priority` 时按规则名排序。 |

条目不能声明模块不支持的 credit 规则或 proposer；研究进程在加载模块时会检查这一点。

**环境**由 `environment` 返回，有两个方法和一个可选的第三个方法。

- `handle(artifact, key, streams)` 用 `artifact` 处理开发 key `key` 的失败，返回 `deployment` 为 null 的案例；该 key 没有失败时返回 `None`。
- `deploy(artifact, case, key, streams)` 执行该案例所提交纠正的后续部署，返回 `{"success": bool, "readings": list}`。
- `attach_deployment(case, deployment)` 返回一个新案例，其中保存 `deployment`，并把其读数作为 `deployment` 读数加到承诺了这些预测的决策中。循环在记入 ledger 之前调用它，因此 `forecast_miss` 能看到部署时的预测失误。没有它时，循环只保存 `case["deployment"]`。

案例遵循 `dozo.rsi.case.v1`。`consulted` 是必需的。`pivotal`、`chosen` 和 `rival` 是可选的，需要它们的 credit 规则会拒绝缺少它们的案例：`forecast_miss` 要求每个读数都有 `chosen` 和 `rival`。`interval` 是预测允许的 bin 列表，而不是数值区间：`forecast_miss` 检查成员关系（`value in interval`），读数的 `value` 不在 chosen 的 interval 中时记一次失误。例如 `{"value": "high", "chosen": {"interval": ["low", "level"]}}` 是一次失误；读数为数值的 plug-in 应先分 bin 再记录。

```json
{
  "key": "ledger-g3-0017-9f3c21aa",
  "artifact": "SHA-256 of the artifact that handled the case",
  "decisions": [
    {"action": {}, "consulted": ["rule names"], "pivotal": ["rules whose removal changes the action"],
     "readouts": [{"stage": "attempt", "value": "a bin",
                   "chosen": {"interval": ["bins the forecast allows"]}, "rival": {"interval": ["bins"]}}]}
  ],
  "submitted": true,
  "deployment": {"success": true, "readings": []},
  "evidence": "plug-in specific, opaque to the loop, used by its predictor"
}
```

**predictor** 在已存案例上为 artifact 评分，不消耗目标执行次数。它提供 `replays_per_case`（整数：单个案例均值的网格步长是其倒数，用于为零先验方差设置下限）、`gain(candidate, incumbent, library, streams)`（返回候选版本减 incumbent 在案例库上的平均成对差及其标准误）、`deployment(case, key, streams)`（返回所提交纠正在部署时成功的预测概率）以及 `pool()`（返回最近一次 gain 所依据的已存案例数）。如果前面的修改使后续选项不再适用，`apply` 可抛出 `dozo.robot_learning.rsi.proposers.IncompatibleEdit` 跳过该组合。首次修改时报错仍会使该代停止。

**evaluator 模块**定义 `development_check(artifact, key, streams, params)`。对 `key` 上的一个 artifact，它返回 `{"verified": bool, "healthy_before": [bool], "healthy_after": [bool], "executions": int}`；该 key 没有可分配的失败时返回 `None`。某个 key 是否有失败不能取决于 artifact，因此在同一 key 上检查 incumbent 和候选版本时，两者要么都返回一行，要么都返回 `None`。`params` 是 line 的 plug-in 参数，与环境所用的相同。

**improver 与 evaluator 的边界。** improver 绝不能看到只属于 evaluator 的状态，例如目标的隐藏机制。两个模块在该代的同一进程中运行，但循环只把 improver 侧的对象交给 credit 规则、proposer 和 predictor，只有 gate 接收 evaluator 模块。improver 模块的导入图不能到达其 evaluator 模块或 `dozo.robot_learning.rsi.gates`。`dozo.robot_learning.rsi.plugins.improver_imports` 从源码读取该导入图：在 plug-in 自己的包内，每个导入都计入，包括函数内部的导入；在其他模块中，只计入导入时就会执行的导入；跳过 `if TYPE_CHECKING:` 块；不跟踪 `importlib.import_module`。`tests/test_rsi_plugins.py` 遍历配置中每个条目的 improver，若导入图到达上述任一模块即失败。

**重放。** 所有随机数都从流工厂 `streams(purpose, *parts)` 中抽取，不要使用全局生成器。循环把它绑定到 `records.stream(seed, purpose, stream_key, generation, *parts)`，即以各部分拼接后的 SHA-256 作为种子的 `random.Random`。按用途和所属 key 命名流，例如 `streams("device", key)`，这样在同一 key 上检查的 incumbent 和候选版本会遇到相同的噪声，同样的种子和 stream key 在任何安装上都会重放同一条 line。循环自身使用 `ledger`、`promotion`、`select` 和 `propose` 这几种用途。流方案和传递状态（案例库、ledger、残差、临时状态、结果、已拒绝的修改、不透明的 `plugin_state` 和待定决定）以 `dozo.rsi.replay.v1` 版本化；任何改动都是新版本。

**plug-in 自己的 credit 规则。** 在导入 improver 模块时用 `credit.register` 注册一个 `dozo.robot_learning.rsi.credit.CreditRule`，在 `CREDIT` 中写出其名称，并同时列在条目的 `credit` 和 `plugin_credit` 中。

**添加 plug-in。**

1. 在 `dozo/robot_learning/` 下所属方向的目录中编写 improver 和 evaluator 模块。
2. 在安装主机的 `configs/robot_learning/rsi.local.json` 中将 `schema_version` 设为 `1`，在 `plugins` 列出所有要提供的插件。参数采用 Studies 的参数格式。
3. 在包含新插件的代码检出目录中，将测试指向站点配置文件或其私有副本，并把 `my_plugin` 换成新条目的 ID。测试会确认该 ID 存在，加载每个条目的 improver 和 evaluator，并检查导入边界。发行版测试单独使用内置示例的副本。

   ```sh
   DOZO_TEST_RSI_CATALOG=/srv/dozo/configs/robot_learning/rsi.local.json \
   DOZO_TEST_RSI_PLUGIN=my_plugin PYTHONPATH=. \
     .venv/bin/python -m unittest tests.test_rsi_plugins.SiteCatalogTest
   ```

4. 与代码一起部署。发布会改变代码版本，因此运行中的 line 会在下一代以 `code_changed` 暂停。

**示例 plug-in。** `dozo.robot_learning.rsi.example` 是一个规则表监督器（`rule_table_v1`），它在模拟目标上修复倾斜的抬举，故障有两种隐藏解释之一：偏心负载或工具偏移。artifact 设定五条规则 `preferred_explanation`、`check_other_side`、`on_miss`、`local_retest` 和 `submit_rule`，并保存一个审查优先级。初始 artifact 假设负载解释，且从不从另一侧抬举，因此只要隐藏解释是工具偏移，它的纠正就会失败。[`improver.py`](../dozo/robot_learning/rsi/example/improver.py) 包含 artifact、语法、环境、`after_reject`（把被拒绝的规则移到审查优先级末尾）和一个闭式 predictor。[`evaluator.py`](../dozo/robot_learning/rsi/example/evaluator.py) 包含 `development_check`。[`target.py`](../dozo/robot_learning/rsi/example/target.py) 模拟机器人；improver 只通过返回读数的 `target.execute` 接触它们，并有测试检查只有 evaluator 读取隐藏的安装状态。它的案例带有预测，但没有 `pivotal`。参数 `difficulty` 可选 `none`（没有 key 失败）、`default` 或 `hard`。

## 本版本的限制

- RSI 只在仿真中、在 plug-in 自己的目标上运行。修订版本只能通过受监督的部署流程到达实体控制站。
- 循环只依据开发检查做决定。若要在密封数据上评测某个修订版本，请把它作为 `rsi_revision` 输入，单独运行一项研究。
- 代运行在 Simulation Computer 上执行，不会放到已注册的机器上。
- proposer 只有 `single_rule` 和 `search`。plug-in 不能添加自己的 proposer，目前也没有语言模型 proposer。
- 站点可替换插件列表。限制和默认值由发布版本提供。
- line 表单不提供案例数量设置；请通过 HTTP 设置。
- line 没有归档操作。已结束的 line 仍会列出，且不计入 `limits.max_lines_per_workspace`。
- 目前还不能在 **Simulation** 页面上把修订版本选作策略。
