# 数据与训练工作台配置


在侧栏或手机菜单点击 **Settings**。弹窗会保留当前场景或训练工作区。管理员在 **Site administration** 下进入 **Site defaults**，调整训练、数据集、加载器或刷新默认值，点 **Save changes** 手动保存。工作区编辑者在 **Research defaults** 中设置本工作区的训练默认值。Simulation Computer 返回此次保存的配置版本。另一位操作员先保存时，当前草稿保留，并提示冲突；**Reload shared defaults** 会用服务器最新值替换共享配置草稿。既有记录保留原始配置版本。在打开较早的工作区中，点 **Reload workspace defaults** 可加载最新默认值后再发起作业。

同一窗口可以同时修改工作区和站点默认值。**Save changes** 先按打开时的站点版本保存工作区覆盖项。若后续分区保存失败，请按提示核对已保存的分区，仅重试尚未保存的修改。普通账号目录更新会重新验证权限，并保留无关草稿。会话或权限变更仍可能关闭受保护的编辑器。

工作台统一使用深色界面和紧凑表格，旧版保存的主题和行距选择不再生效。**Preferences → Time zone**（默认 UTC，可选 Local）决定当前浏览器中工作台所有时间的写法，同样需要手动保存。通知在 Notifications 页面设置。从关闭按钮、遮罩、Escape 或浏览器返回键退出时，有未保存修改会提示 **Keep editing** 或 **Discard changes**。**Devices & access** 显示连接地址和标定信息，机器和设备的实时硬件状态以及设备接入设置请打开其中链接的 **Hardware → Status**。

研究服务根据部署上限校验修改，然后原子替换 `configs/research/workbench.overrides.json`。该文件只记录与 `workbench.json` 的差异，代码重新部署后继续生效。HTTP 写入使用 `PUT /api/research/config`、动作头 `settings` 和当前 `X-Dozo-Config` 版本。获授权的浏览器可从任一工作台入口操作。

## 修改示例

把 `training.default_epochs` 改为 `24`，新训练运行就会预填 24 轮。该值须小于等于 `training.max_epochs`。在研究主机同目录修改一个副本，再重命名覆盖配置文件。刷新网页后核对新值。HTTP 服务在下一次请求时读取并检查整个文件。工作进程发现版本变化后会释放作业，由管理进程重新加载配置。配置无效时研究接口返回 HTTP 503，可查看服务日志指明的字段，修正文件或恢复上一份有效配置。

训练运行保存生效的配方、轮次、学习率、数据摘要和父运行。续跑使用当时保存的参数。每个数据版本记录全部来源的实际划分。同名、来源及分配完全相同的发布会返回原有版本，保留它首次发布时的配置来源。

## 字段说明

下表的例子来自仓库默认文件。服务会拒绝重复键、未知版本、缺失或多余字段、类型错误、非有限数值及自相矛盾的上下限。模型特征顺序、动作单位和兼容性标识由带版本号的数据通道和训练配方定义。

| 字段 | 例子 | 含义 |
| --- | --- | --- |
| `schema_version` | `1` | 当前软件理解的配置格式版本。 |
| `dataset.max_sources`、`max_name_length` | `256`、`100` | 一个版本最多纳入多少条不同实验，名称最多包含多少个可打印字符。 |
| `dataset.preview_page_size`、`max_preview_page_size` | `8`、`64` | 检查器默认每页样本数，以及接口允许的一次预览上限。 |
| `dataset.capture_threads` | `4` | 一个网页服务进程中所有数据发布请求共享的采集线程数。 |
| `dataset.validation_fraction` | `0.2` | 对唯一轨迹内容的哈希排序，按此比例向下取整，取靠前的组作为验证集。只有一组时全部用于训练。有两组及以上至少保留一组验证。 |
| `training.default_recipe` | `state-transition-linear` | 工作台仅在配方可用且兼容所选数据集时采用该默认值，其他情况请自行选择。直接调用训练 API 并省略配方时，系统会回退到第一个兼容的数值配方。微调沿用父运行的配方。 |
| `training.default_epochs`、`max_epochs` | `12`、`500` | 新训练运行的默认更新轮数和最大可用轮数。 |
| `training.default_learning_rate`、`finetune_learning_rate`、`max_learning_rate` | `0.03`、`0.01`、`1` | 从头训练和微调的默认学习率，以及允许的最大正学习率。 |
| `training.workers` | `2` | 服务启动的进程数和同时运行的作业上限。单独启动工作进程时可指定更少的数量。 |
| `training.heartbeat_seconds`、`lease_seconds`、`idle_seconds` | `4`、`30`、`0.25` | 心跳间隔、任务占用有效期以及两次队列检查间的最长等待时间。本机提交可提前唤醒管理进程。心跳和空闲间隔都应短于有效期。 |
| `training.shutdown_grace_seconds` | `4` | 所有子进程正常结束的总等待时间，应小于 systemd 服务停止超时。 |
| `training.jobs_per_page`、`max_jobs_per_page` | `100`、`1000` | 作业列表默认返回的最近记录数和数量上限。 |
| `loader.batch_size`、`max_batch_size` | `64`、`4096` | PyTorch 每个批次读取的默认样本数和上限。 |
| `loader.workers`、`max_workers` | `0`、`32` | 每个分布式 rank 的数据读取子进程默认数量和上限。零表示在调用进程中读取。 |
| `loader.prefetch`、`max_prefetch`、`pin_memory` | `2`、`8`、`false` | 每个读取进程预取的批次数、上限，以及是否默认使用锁页内存。预取在使用读取子进程时生效。 |
| `api.max_body_bytes` | `131072` | 研究写请求允许的最大正文字节数。 |
| `api.stream_chunk_bytes`、`spool_memory_bytes` | `65536`、`1048576` | 每次复制或校验的字节数，以及完整性校验时导出缓冲的内存上限。超过上限时转存临时磁盘。 |
| `api.sqlite_timeout_seconds` | `10` | 数据集目录与作业队列等待数据库锁的时间。 |
| `ui.versions_poll_ms`、`sources_poll_ms` | `30000`、`60000` | 数据版本列表和可选源实验的刷新间隔，单位毫秒。 |
| `ui.jobs_poll_ms`、`detail_poll_ms` | `2500`、`60000` | 作业状态和数据集详情的刷新间隔，单位毫秒。 |

Simulation Computer 把生效的 `ui` 刷新间隔（包括管理员保存的覆盖值）写入 `/workbench/site.js` 的 `research_ui`。数据和训练页面从第一次读取起就按这些间隔刷新，不必等待 `/api/research/workspace-defaults`。修改在浏览器标签页重新加载工作台后生效。

## API 调用与追溯

先读取 `GET /api/research/config`，核对要提交的参数，再把响应的 `revision` 放入 `X-Dozo-Config` 请求头。所有训练和数据写入，包括取消、重试，都需要此头，以及原有的操作员、Origin 和动作头校验。缺少版本时返回 HTTP 428，配置已更新时返回 HTTP 409，提交不会生效。重新读取并确认新配置后再提交。相同请求 ID 对应原作业的配置。

新发布的数据版本和作业保留配置摘要，使用 `GET /api/research/config/<revision>` 可读取当时的完整参数。配置快照位于 `/opt/dozo/current/var/dozo/config/research/`，读取时校验 SHA-256。备份时将 `var/dozo/config`、`var/dozo/datasets`、`var/dozo/training` 一并纳入同一时点。旧记录的配置版本显示为未记录，原有的数据划分、训练参数和权重可以继续查看。

[数据与训练操作手册](data-training.zh-CN.md) · [English configuration reference](research-config.en.md)

## 已注册的研究

`configs/robot_learning/studies.json` 保存运行限制和 RSI 内部执行条目。新工作区没有预注册的用户研究。请先安装研究模块，再到需要它的各个工作区[注册研究](studies.zh-CN.md#在页面上注册研究)。网关将修订保存到 `var/dozo/studies/registry/<workspace>.json`。启动或取消运行时，将当前工作区返回的目录版本填入 `X-Dozo-Study-Config`，它涵盖发布配置和工作区登记内容。注册表格式错误时需要先修正。

每次运行都会保存注册表版本、所属研究条目的摘要以及准入时生效的限制。修改或删除条目后，已有的运行仍可读取，已固定的文件仍可下载。只要研究 ID 和阶段 ID 仍然存在，就可以继续选择旧版本下的父运行。

| 字段 | 单位与范围 | 出厂值 | 作用 |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | 已安装服务能够识别的注册表格式。 |
| `limits.max_active_runs_per_study` | 次，至少为 1 | `1` | 同一工作区内同一项研究允许的排队或运行中的运行数。超出时启动请求返回冲突。 |
| `limits.run_timeout_s` | 秒，至少为 1 | `86400` | 从准入开始计算的墙钟时间上限。监督进程会停止方案并记录 `timeout`。例如 `7200` 会在两小时后停止运行。 |
| `limits.max_request_bytes` | 字节，至少为 1 | `65536` | 启动请求体的最大长度。 |
| `limits.max_report_bytes` | 字节，至少为 1 | `4194304` | 会被校验和显示的 `report.json` 的最大长度。超出时运行以 `invalid_report` 失败。 |
| `limits.max_artifact_files` | 个，至少为 1 | `512` | 一次运行可以在其目录中留下的文件数上限。超出时运行失败。 |
| `limits.max_string_chars` | 字符，至少为 1 | `256` | `string` 参数值的最大长度。 |
| `limits.log_tail_bytes` | 字节，至少为 1 | `16384` | 随运行返回的日志片段大小。0.3.1 版 agent 可在远程下载的 64 MiB 额度内为末尾输出预留这些字节，最多 32 MiB。例如 `32768` 保留最后 32 KiB。已有运行继续使用各自记录的上限。 |
| `limits.max_sweep_runs` | 运行次数，至少为 1 | `64` | 一次参数扫描最多可发起的运行数，即各取值数量的乘积。例如 5 个种子 × 2 种翻转次数为 10。已有扫描不受影响。 |
| `limits.max_workspace_studies` | 研究数，至少为 1 | `64` | 一个工作区在页面上可注册的有效研究上限。已归档的不计入。调低后已有研究保留。 |
| `studies[].id` | 小写短标识，1 到 48 个字符 | — | 保存在每次运行中的稳定标识。编辑条目时请保持不变。 |
| `studies[].title`、`description` | 文本，分别最多 120 和 1200 个字符 | — | 显示在页面上。 |
| `studies[].module` | 以点分隔的 Python 模块路径 | — | 带有 `__main__` 入口、能被研究解释器导入的模块。 |
| `studies[].needs_gpu` | `true` 或 `false` | — | `true` 为运行保留研究 GPU 并暴露一张显卡。`false` 对方案隐藏所有显卡。 |
| `studies[].gpu_memory_gb` | 数值，大于 0 且不超过 1024 | 不设置 | 可选，仅用于 GPU 研究。方案在单块 GPU 上需要的可用显存（GB），例如 `18`。分配到已注册机器时，扣除该机器的预留显存后仍需满足这一数值。已有运行不受影响。 |
| `studies[].phases[]` | `id`、`title`、`description`、`requires` | — | 运行顺序。`requires` 列出前置阶段 ID，启动时必须为每个前置阶段选择一次已完成的运行作为父运行。 |
| `studies[].parameters[]` | `name`、`type`、`default`、`doc`，可选 `unit` 和 `phases` | — | 一个表单字段。`type` 为 `int`、`float`、`string`、`choice`，安装 RSI 后还可使用 `rsi_revision`。修订参数的默认值为空，不设置范围、选项或单位。数值需要 `min` 和 `max`。选项需要 `choices`。`phases` 把字段限制在列出的阶段内。省略时每个阶段都提供该字段。 |

例如，`{"name": "histories", "type": "int", "default": 32, "min": 1, "max": 512, "unit": "histories", "doc": "Independent supervisor histories.", "phases": ["sealed"]}` 只在 sealed 阶段提供一个 1 到 512 的整数字段，并预填 32。出厂注册表只列出一项研究 `rsi-generation`，它只由 RSI 驱动程序启动（见下文）。未安装 RSI 组件时，它不会出现在目录中。

## RSI

RSI（递归自我改进）是可选的研究组件。它不包含在 `full` 中，只有在 `--research-components` 中明确写出 `rsi` 时才会安装。组件关闭时，RSI 的路由和导航入口都不存在，Studies 目录中也不显示 `rsi-generation` 研究。line 及其状态和 plug-in 约定见[运行 RSI line](rsi.zh-CN.md)。

`configs/robot_learning/rsi.json` 提供限制、默认值和可选示例。站点可在安装主机上创建 `configs/robot_learning/rsi.local.json`，只填写 `schema_version`（整数 `1`）和 `plugins`（按下表填写，整体替换插件列表）。例如 `{"schema_version":1,"plugins":[]}` 会阻止新建 line，直到站点登记插件。没有该文件时只提供示例。工作台不会预选任何插件。

请原子替换文件。条目无效时目录暂停服务，修正后恢复。网关重新读取变化并根据生效配置计算版本摘要。创建 line 时可在限制内覆盖各项 `line_defaults`。已有 line 保留原设置。若插件改变或被移除，相关 line 会在下一代开始前暂停。恢复兼容条目，核查配置后再继续。文件只保存在主机及其私有备份中。

`rsi-generation` 是 `studies.json` 中带有 `"managed_by": "rsi"` 的受管研究，只有 RSI 驱动程序可以启动它。Studies 页面以只读方式列出它的运行，通过 HTTP 启动会被拒绝。工作区不能注册带 `managed_by` 的研究，也不能使用 ID `rsi-generation`。它的 `generation` 参数最大值为 `limits.max_generations - 1`，因此两者需要一起修改。

| 字段 | 单位与范围 | 出厂值 | 作用 |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | 已安装服务能够识别的配置格式。 |
| `limits.max_lines_per_workspace` | 条，至少为 1 | `32` | 同一工作区内尚未结束的 line 数量。已结束的 line 仍可读取，不计入。超出时新建请求被拒绝。 |
| `limits.max_active_lines_per_workspace` | 条，从 1 到 `max_lines_per_workspace` | `4` | 同一工作区内可同时运行一代的 line 数量，其余等待。例如 `2` 表示一次运行两条。 |
| `limits.max_generations` | 代，至少为 1 | `64` | 一条 line 最多运行的代数。已有 line 保留创建时的值。 |
| `limits.max_ledger_cases` | 例，至少为 1 | `64` | 一代为记入信用账本而收集的失败键数量。值越大，信用依据越多，对目标的执行次数也越多。 |
| `limits.max_promotion_cases` | 例，至少为 1 | `64` | 一代为判定候选而进行的成对开发检查的最大次数。 |
| `limits.max_library_cases` | 例，至少为 1 | `64` | line 的 case 库为回放最多保留的 case 数。 |
| `line_defaults.stream_key` | 整数，至少为 0 | `0` | 新建 line 与其 seed 一起使用的回放随机流。修改它可用新的随机抽样重跑一条 line。 |
| `line_defaults.ledger_cases` | 例，从 1 到 `limits.max_ledger_cases` | `12` | 一代为信用账本收集的失败键数量。创建请求可在限制内覆盖。 |
| `line_defaults.promotion_cases` | 例，从 1 到 `limits.max_promotion_cases` | `24` | 一代为判定候选而进行的成对开发检查次数。 |
| `line_defaults.library_cases` | 例，从 1 到 `limits.max_library_cases` | `48` | line 的 case 库为回放保留的 case 数。 |
| `line_defaults.shortlist_cases` | 例，从 1 到 `limits.max_library_cases` | `12` | `search` proposer 为每个候选评分所用的已存 case 数。 |
| `line_defaults.shortlist` | 个，至少为 1 | `8` | `search` proposer 评分后保留的候选数。 |
| `line_defaults.min_predicted_gain` | 比率差，至少为 0 | `0.02` | `search` proposer 提出候选所需的最小预测增益。例如 `0.05` 更严格。 |
| `plugins[].id` | 小写 slug，1 到 48 个字符 | `example` | 保存在每条 line 中的稳定标识。编辑条目时请保持不变。 |
| `plugins[].title`、`description` | 文本，分别至多 120 和 1200 个字符 | — | 创建 line 时显示。 |
| `plugins[].module` | `dozo.robot_learning.` 下的点分模块路径 | `dozo.robot_learning.rsi.example.improver` | improver 模块。配置检查不会导入它，研究进程会导入并与条目核对。 |
| `plugins[].artifact_kind` | 小写名称 | `rule_table_v1` | line 所改进的 artifact 类型，必须与模块的 `ARTIFACT_KIND` 一致。 |
| `plugins[].credit` | 名称 | `outcome`、`forecast_miss`、`random` | line 可选的信用规则。每项要么是内置规则（`outcome`、`forecast_miss`、`random`），要么列在 `plugin_credit` 中。 |
| `plugins[].plugin_credit` | 名称，可选 | 不设置 | plug-in 模块自己定义的信用规则。研究进程加载模块时会确认它们。 |
| `plugins[].proposers` | 名称 | `single_rule`、`search` | line 可选的 proposer，模块必须支持每一项。 |
| `plugins[].gates` | `paired_fixed`、`paired_sequential` | 两者都有 | line 可选的 gate。 |
| `plugins[].predictor` | `true` 或 `false` | `true` | plug-in 是否能在已存 case 上为 artifact 打分。`paired_sequential` 要求为 `true`。 |
| `plugins[].needs_gpu`、`gpu_memory_gb` | `false`；`0`，可选 | `false`、`0` | 此版本中 RSI plug-in 运行时不持有 GPU 租约，因此 `needs_gpu` 必须为 `false`，`gpu_memory_gb` 不设置或为 `0`。配置检查会拒绝 `needs_gpu: true`，提示 "RSI plug-ins run without a GPU lease in this release; set needs_gpu to false." |
| `plugins[].parameters[]` | 同 `studies[].parameters[]`，但没有 `phases` | — | 一个 line 设置。`type` 为 `int`、`float`、`string` 或 `choice`，数值需要 `min` 和 `max`，选项需要 `choices`。出厂的 `difficulty` 是 `none`、`default`、`hard` 三选一，默认 `default`。 |
| `gate_defaults.paired_fixed.gain_margin` | 成功率差，数值或 `null` | `null` | 在已分配的样本上，候选相对当前版本的最低已验证成功率增幅。例如 0.05 代表 5 个百分点。`null` 表示必须由 line 表单提供。 |
| `gate_defaults.paired_fixed.healthy_loss_tolerance` | 比例，至少为 0，或 `null` | `null` | 从通过转为失败的数量占全部配对健康起点的比例上限。`null` 表示必须由 line 表单提供。 |
| `gate_defaults.paired_sequential.accept` | 概率，大于 `reject` 且小于 1 | `0.95` | 提升为正的后验概率达到该值时，检验提前停止并晋升。 |
| `gate_defaults.paired_sequential.reject` | 概率，大于 0 且小于 `accept` | `0.05` | 后验概率低于该值时，检验提前停止并拒绝。 |
| `gate_defaults.paired_sequential.final_accept` | 概率，大于 0 且小于 1 | `0.8` | case 用完仍未提前停止时，晋升所需的后验概率。 |
| `gate_defaults.paired_sequential.rollback` | 概率，大于 0 且小于 1 | `0.2` | 临时 artifact 优于被替换版本的概率降至 `rollback` 或更低时回滚。例如 `0.1` 会更少回滚。 |
| `gate_defaults.paired_sequential.min_signal` | 先验标准差倍数，至少为 0 | `1.0` | 候选的预测提升达到该倍数的先验标准差才会被测试。`0` 表示测试每个候选。 |
| `gate_defaults.paired_sequential.outcome_variance_floor` | 方差，大于 0 | `0.05` | 成对差值方差的下限，避免少量相同结果看起来过于确定。 |
| `gate_defaults.paired_sequential.untrusted_bias` | 成功率差，至少为 0 | `0.5` | 部署残差不足时假定的预测偏差。值越大，先验越谨慎。 |
| `gate_defaults.paired_sequential.healthy_loss_tolerance` | 比例，至少为 0 | `0.0` | 从通过转为失败的数量占原先通过的健康起点的比例上限。例如 `0.05` 表示原先通过的每二十个起点最多一个转为失败。 |

**New line** 中代数、种子或门槛设置无效时，**Start line** 不可用。健康起点的损失容忍度大于 1 会允许所有损失，界面会提示核对比例。3% 应填写 0.03。浏览器支持的整数种子范围为 −9007199254740991 至 9007199254740991。请在摘要中核对即将固定的门槛，特别注意负增益和绝对值超过 1 的增益。已有配置保留原值。

例如，把 `gate_defaults.paired_sequential.accept` 提高到 `0.97`，gate 会更少提前停止。它只影响新建的 line，因为运行中的 line 保留创建时的 gate 设置。
