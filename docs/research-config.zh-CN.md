# 数据与训练工作台配置


在侧栏或手机菜单点击 **Settings**。弹窗会保留当前场景或训练工作区。进入 **Research defaults**，调整训练、数据集、加载器或刷新默认值，点 **Save changes** 手动保存。3090 返回此次保存的配置版本。另一位操作员先保存时，当前草稿保留，并提示冲突；**Reload shared defaults** 会用服务器最新值替换共享配置草稿。既有记录保留原始配置版本。在打开较早的工作区中，点 **Reload workspace defaults** 可加载最新默认值后再发起作业。

**Preferences** 用于当前浏览器的外观、时钟和通知，同样需要手动保存。从关闭按钮、遮罩、Escape 或浏览器返回键退出时，有未保存修改会提示 **Keep editing** 或 **Discard changes**。**Devices & access** 显示实时设备状态、连接地址和标定信息。

3090 服务根据部署上限校验修改，然后原子替换 `configs/research/workbench.overrides.json`。该文件只记录与 `workbench.json` 的差异，代码重新部署后继续生效。HTTP 写入使用 `PUT /api/research/config`、动作头 `settings` 和当前 `X-Dozo-Config` 版本。获授权的浏览器可从任一工作台入口操作。

## 修改示例

把 `training.default_epochs` 改为 `24`，新作业就会预填 24 轮。该值须小于等于 `training.max_epochs`。在 3090 同目录修改一个副本，再重命名覆盖配置文件。刷新网页后核对新值。HTTP 服务在下一次请求时读取并检查整个文件。工作进程发现版本变化后会释放作业，由管理进程重新加载配置。配置无效时研究接口返回 HTTP 503，可查看服务日志指明的字段，修正文件或恢复上一份有效配置。

训练作业保存生效的配方、轮次、学习率、数据摘要和父作业。续跑使用当时保存的参数。每个数据版本记录全部来源的实际划分。同名、来源及分配完全相同的发布会返回原有版本，保留它首次发布时的配置来源。

## 字段说明

下表的例子来自仓库默认文件。服务会拒绝重复键、未知版本、缺失或多余字段、类型错误、非有限数值及自相矛盾的上下限。模型特征顺序、动作单位和兼容性标识由带版本号的数据通道和训练配方定义。

| 字段 | 例子 | 含义 |
| --- | --- | --- |
| `schema_version` | `1` | 当前软件理解的配置格式版本。 |
| `dataset.max_sources`、`max_name_length` | `256`、`100` | 一个版本最多纳入多少条不同实验，名称最多包含多少个可打印字符。 |
| `dataset.preview_page_size`、`max_preview_page_size` | `8`、`64` | 检查器默认每页样本数，以及接口允许的一次预览上限。 |
| `dataset.capture_threads` | `4` | 一个网页服务进程中所有数据发布请求共享的采集线程数。 |
| `dataset.validation_fraction` | `0.2` | 对唯一轨迹内容的哈希排序，按此比例向下取整，取靠前的组作为验证集。只有一组时全部用于训练。有两组及以上至少保留一组验证。 |
| `training.default_recipe` | `state-transition-linear` | 新作业的首选配方。所选通道与默认配方不兼容时，选用第一种兼容配方；微调时沿用父作业的配方。 |
| `training.default_epochs`、`max_epochs` | `12`、`500` | 新作业的默认更新轮数和最大可用轮数。 |
| `training.default_learning_rate`、`finetune_learning_rate`、`max_learning_rate` | `0.03`、`0.01`、`1` | 从头训练和微调的默认学习率，以及允许的最大正学习率。 |
| `training.workers` | `2` | 服务启动的进程数和同时运行的作业上限。单独启动工作进程时可指定更少的数量。 |
| `training.heartbeat_seconds`、`lease_seconds`、`idle_seconds` | `4`、`30`、`0.25` | 心跳间隔、任务占用有效期和空队列轮询间隔。心跳和空闲间隔都应短于有效期。 |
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

## API 调用与追溯

先读取 `GET /api/research/config`，核对要提交的参数，再把响应的 `revision` 放入 `X-Dozo-Config` 请求头。所有训练和数据写入，包括取消、重试，都需要此头，以及原有的操作员、Origin 和动作头校验。缺少版本时返回 HTTP 428，配置已更新时返回 HTTP 409，提交不会生效。重新读取并确认新配置后再提交。相同请求 ID 对应原作业的配置。

新发布的数据版本和作业保留配置摘要，使用 `GET /api/research/config/<revision>` 可读取当时的完整参数。配置快照位于 `/opt/dozo/current/var/dozo/config/research/`，读取时校验 SHA-256。备份时将 `var/dozo/config`、`var/dozo/datasets`、`var/dozo/training` 一并纳入同一时点。旧记录的配置版本显示为未记录，原有的数据划分、训练参数和权重可以继续查看。

[数据与训练操作手册](data-training.zh-CN.md) · [English configuration reference](research-config.en.md)
