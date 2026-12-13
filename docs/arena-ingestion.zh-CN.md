# 导入榜单、论文与外部评测

默认矩阵也展示本工作区导入成功的模型和已登记且启用的算法。没有公开榜单身份的模型按 Hugging Face 提交版本或适配器版本独立列行。工作区编辑者可以将来源成绩明确映射到该版本，未获成绩的单元格显示为横线。点击该行可查看来源和映射成绩，勾选 **Has a result** 可仅查看已有成绩的条目。

进入 **Model arena → Sources → Import**，先确认当前 workspace。编辑者可以读取来源、归档论文、发布对比列和审核外部结果。工作区成员可以查阅记录、下载证据。矩阵的 **Columns** 设置控制个人显示哪些榜单。

## 比较公开成绩

在 **Overview** 选择两到四个模型，打开 **Compare**。分组行优先采用基础模型自己的汇总分。缺少汇总分时，采用得分最高的变体。卡片会链接到实际参评的变体，所有子任务成绩均取自同一检查点。规格和硬件估算对应所选模型。要精确比较单个检查点，可开启 **Variants as rows** 或从 **Leaderboards** 选择。

在 **Suite by suite** 中从 **Points** 切换到 **Heatmap**，可对比 0 到 100 范围内已核验的参考协议成绩。百分比与分值分图展示，短横线表示缺失或不可比。点击数值可查看来源。进入 **Leaderboards** 后，在 **Scores by memory budget** 中可按对数刻度查看内存需求与成绩的关系。展开 **View chart data** 可查看精确数值和证据。

**Hardware fit** 将模型的内存需求与两档参考预算进行比较。[Arena 配置](../configs/model_arena/registry.json) 中的 `computers.simulation.capacity_gib` 默认为 24 GiB 独立显存，`computers.onboard.capacity_gib` 默认为 64 GiB 共享内存。两者均应为正数。例如，将显存预算改为 48 GiB 后，重启网关即可更新适配标记和筛选结果。已发布成绩、训练要求和历史运行记录保持不变。站点的机器及其当前用量可在 **Compute** 查看。

Compare 默认选择所选模型中已核验且符合参考协议的成绩最多的基准。数量相同时，依次按已有成绩的覆盖数和列顺序选择。手动指定的基准或链接中的基准优先。查看来源后点击 **Compare** 标签，可回到原先选定的模型和基准。**Copy link** 也会保留这两项选择。

分享的榜单链接保留当前查看范围（跟踪列表或完整列表），不覆盖阅读者已保存的个人偏好。具体条目仍由当前工作区和最新测量决定。名次斜杠后的数字是参与排名的条目总数。**Publisher** 按发布方完整官方榜单统计。**Arena** 按搜索和筛选前有成绩的行统计。Overview 默认合并变体，Leaderboards 则按检查点分别排名。开启 **Same protocol only** 后，Arena 排名仅采用已核验的参考协议成绩。Compare 也按此规则计算当前模型列表中的 Arena 名次，每个子任务的胜负仅根据所选模型中符合条件的成绩判断。**≠** 表示评测协议不同。

在 **Overview** 点击已发布的成绩或列标题进入 **Leaderboards**，会保留所选的排名规则。手机上可横向滑动 **Overview** 矩阵，模型名保持固定。**Leaderboards** 将公开成绩和单位分组显示在对应模型下方。点击列表上方的指标可排序，点击分数可打开来源。参数量缺失时显示 **Not stated**，不显示来源标签。

**Needs attention** 汇总待审核的变更、缺少已核验证据的成绩和无法访问的来源。**Sources** 标签上的数字只统计待审核的变更。

上游来源发生变更或无法访问时，Compare 会提示当前展示的是已保存的成绩。点击来源链接可在 **Sources → All sources** 中定位到高亮行。**No live version** 表示尚未记录在线检查获取的版本，**Saved scores available** 表示仍可查看已保存的成绩。卡片注明榜单版本或证据核验日期。在 **Sources** 中，横向滚动到版本和重试按钮时仍可看到来源名称。

## 导入榜单或论文

1. 对公开 HTTPS 榜单、Hugging Face Space、结构化导出、DOI 落地页或 arXiv 论文，选择 **Link**。已有本地 CSV、JSON 或 PDF 时选择 **Upload CSV, JSON or PDF**，再填写出版方引用地址。例如文件可以是下载的论文 PDF，引用地址可以是论文 DOI。
2. 点 **Read source** 后，Simulation Computer 在后台下载并解析。关闭网页也能继续。下次展开 **Recent source reads** 可重新打开最近任务、查看失败原因。每个工作区默认保留最近 12 个任务。
3. 阅读论文时，核对表标题、页码、预览图和列名。切换表格使用同一份下载内容。PDF 会展示原页上的表格区域。遇到扫描件、无可提取表格的论文或只有摘要的 DOI 页面，可以填写标题，点 **Save citation and document** 保存引用和实际取得的文档。要提取全文表格，可以另行上传全文 PDF。当前解析器不做 OCR，也不会登录出版商账户。右侧 **Paper library** 的文件类型可以区分 HTML 页面与 PDF。
4. 填写评测协议、指标、单位、排序方向。0.925 用 **fraction**，92.5 用 **%**。指定模型列和分数列，逐行检查模型映射。微调版本或实验条件不同的条目可以保留原标题。缺失值不记分。排名使用中心估计，榜单详情保留已识别的 ± 表达式，引用标准差或置信区间时可核对原始表格。
5. 点 **Add leaderboard** 将快照和榜单写入工作区。在矩阵中打开 **Columns**，启用新榜单。**Workspace rank** 根据导入值和排序方向计算，发布方官方排名有单独标识。在榜单详情点击 **Download source snapshot** 可取得原始字节。刷新失败时保留上次成功的值并记录日期和错误。已上传的表格可重新导入为新榜单。论文表格位置、表头或身份发生变化时，需要重新核对导入。

所有来源按工作区授权。后台只向公开 HTTPS 来源读取内容，客户端的账户凭据不会发往出版方，来源脚本不会执行。默认文本表上传上限为 64 KiB，PDF 和外部证据上传上限均为 8 MiB。站点运维人员可在 `configs/model_arena/imports.json` 调整。

## 连接自己的评测 Agent

外部评测器在研究者自己的环境运行。DOZO 接受符合协议的证据，按内置规则计算指标，从不执行上传的评测代码。编辑者在发布前检查证据内容与来源。

1. 展开 **External agent submissions → Submission credentials**，输入可辨认的名称，选择 **Issue credential**。将只显示一次的令牌存入评测器的密钥管理工具。签发者须持续拥有该工作区的编辑权。令牌默认七天后过期，点 **Revoke** 可立即撤销。请使用工作台的实际 HTTPS 地址并信任实验室 CA。
2. 使用请求头 `Authorization: Bearer <token>` 调用 `GET /api/v1/arena/protocols`。响应包含 v1 JSON Schema、注册模型 ID、已发表 benchmark/suite ID，以及可接入的实测协议。协议给出任务、种子、初始状态、环境版本与协议摘要。网页登录使用会话，外部程序使用单独签发的令牌。
3. 通过 `POST /api/v1/arena/artifacts` 上传原始证据。支持 JSON、PDF、HTML、CSV 和纯文本。保留返回的 `sha256`。工作区内重复的相同证据会去重。
4. 使用 `Content-Type: application/json` 和固定的 `Idempotency-Key` 向 `POST /api/v1/arena/submissions` 提交结构化记录。网络中断时，用相同的键和内容重试。返回的收据初始为 `pending_review`。原令牌可通过 `GET /api/v1/arena/submissions/{id}` 查状态。
5. 在收件箱核对 checkpoint、协议、测量值、引文定位和证据附件。填写审核说明，点 **Accept result** 或 **Reject result**。批准后结果进入同一平台的工作区榜单，拒绝保留证据与收据。每个精确 checkpoint 显示最新获批记录，旧证据保留于收件箱与审核快照。

### 论文已发表结果

以下为**格式示例**。URL、摘要、指标值和行定位均为占位内容，正式提交时应替换为真实论文证据。

```json
{
  "schema_version": 1,
  "kind": "published_claim",
  "model_id": "pi05",
  "checkpoint_revision": "paper-reported variant",
  "benchmark_id": "libero",
  "suite_id": "spatial",
  "source_url": "https://example.org/paper.pdf",
  "locator": "Table 2, Spatial column, variant row",
  "protocol": "Publisher's exact task set, split and evaluation conditions",
  "value": 92.5,
  "artifact_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

该记录使用注册 suite 的单位。审核者需对照原文表格定位核验。来源摘要、suite 和评测条件相同的声明才进入同一列。平台区分论文声明、外部测量、本地实验和发布方官方排名。

### 外部真实评测

以 API 当前返回的协议为准。初始支持的 `libero-spatial-smoke` 有两个 LIBERO 任务，每个任务一个初始状态。它适合做两次试验的烟雾测试，不能直接与公开的 500-episode LIBERO Spatial 榜单比分。

先上传一个 JSON 格式的原始证据文件，字段如下。

| 字段 | 含义 |
| --- | --- |
| `schema_version` | 整数 1 |
| `model_id`、`checkpoint_revision`、`checkpoint_sha256` | 模型注册 ID、人可读版本、被测 checkpoint 的精确 SHA-256 |
| `protocol_sha256`、`environment_revision` | 从当前协议读取，原样写入 |
| `evaluator_revision` | 实际评测实现的 SHA-256 |
| `episodes` | 每个任务和初始状态一项，严格包含 `task`、`initial_state`、`seed`、`outcome`。终态为实测的 `success`、`failure` 或 `timeout` |

提交记录使用 `schema_version`、`kind: "evaluation_run"`、`model_id`、`checkpoint_revision`、`checkpoint_sha256`、`protocol_id`、`protocol_sha256`、`evaluator_revision` 和证据的 `artifact_sha256`。系统核对两份记录是否一致，检查缺失、重复或错误试验，按成功数除以计划总试验数计算。超时计入分母。例如一次成功、一次超时就是 1/2 = 50%。平台能验证证据的内容和统计计算，审核者负责确认实验来源。

用真实的 `episodes.json` 与 `submission.json` 可运行以下命令。令牌从本机密钥管理工具注入环境变量。

```sh
export DOZO_URL=https://your-research-host:8765
export DOZO_CA=/path/to/lab-ca.pem
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" "$DOZO_URL/api/v1/arena/protocols"
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" -H 'Content-Type: application/json' --data-binary @episodes.json "$DOZO_URL/api/v1/arena/artifacts"
# Copy the returned digest into submission.json before submitting.
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" -H 'Content-Type: application/json' -H 'Idempotency-Key: evaluation-2026-11-26-01' --data-binary @submission.json "$DOZO_URL/api/v1/arena/submissions"
```

400 表示格式、证据或协议不符合要求；401 表示凭据无效或过期；403 表示有效角色或连接条件不满足；409 表示幂等键冲突或该结果已审核；413 表示体积超限。修改内容须使用新键。

## 保存与恢复

队列、论文原文、提交记录、快照、凭据摘要与获批榜单存储在研究主机的 `var/dozo/arena/leaderboards.sqlite3`，按 workspace 分区。将该数据库纳入平台的一致性备份。服务启动时由单一工作进程恢复中断的读取。需要长期保留的内容请显式保存为论文或榜单。一次审核与对应榜单更新在同一事务提交。关掉网页再打开，仍可查看已保存的成绩并下载原文或证据。
