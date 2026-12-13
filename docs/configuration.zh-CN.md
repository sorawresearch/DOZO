# 配置 DOZO

创建私有站点配置 `configs/project/site.local.json`。使用 `python3 scripts/setup_site.py --help` 查看可用字段。主机地址、浏览器来源、受信操作员、设备名称和 USB 标识由安装者提供。默认设置使用本机地址，物理通道需显式配置并接入。按需添加工作站，完成独立硬件标定后才能解释物理坐标。[安装指南](deployment-guide.zh-CN.md)

| 配置归属 | 内容 |
| --- | --- |
| 站点 | 编辑[站点 YAML](../configs/project/site.example.yaml) 或使用安装参数，两种方式都生成同一份主机、HTTPS 来源和硬件绑定配置。[应用修改](site-setup.zh-CN.md) 配置中未通过 `labels.research` 或 `labels.workcell` 命名时，两台主机分别显示为 **Simulation Computer** 和 **Onboard Computer**。只有 `network.workcell.enabled` 为 true，且相机设置了 `camera.serial`、机械臂列在 `arms.ports` 中（例如 `"arm_A": "/dev/serial/by-id/usb-…"`）时，设备才算已配置。工作台隐藏未配置的设备，网关拒绝接入它们。这些设备已保存的接入选择会保留，配置完成后恢复。 |
| Agentic Robotics | [基础策略](../configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json) 管理决策模型与参数。 |
| VLA | [算法配置](../configs/robot_learning/policies/vla) 定义检查点与微调参数。 |
| 世界动作模型与作业 | [训练设置](../configs/research/workbench.json) 定义训练配方、队列和预算。 |
| 仿真 | [仿真目录](../configs/simulation/workbench.json) 定义实际可运行的引擎、任务、方法和可选模型。`execution.gpu_index` 是仿真工作使用的物理显卡编号（与 `nvidia-smi` 的编号一致），用于场景运行、需要 GPU 的研究运行和世界学习活动（整数，最小 0，默认 `0`；例如在 0 号卡承担其他工作的主机上设为 `1`）。若该卡上已有其他计算进程，运行会被拒绝。修改只影响之后启动的运行。 |
| 科研助手 | [助手配置](../configs/assistant/assistant.json)接受整数 `schema_version` 1。`workspace_defaults.providers` 中的所有提供商出厂均为 `enabled: false`。编辑者在验证后开启：托管提供商的密钥能列出模型、Local 服务有应答，或套餐已向编辑者账户开放并在 Simulation Computer 上登录。已将提供商保存为开启的工作区保持开启。`worker.minimum_node_version` 指定最低稳定版 Node（主版本.次版本.补丁，默认 `22.19.0`，例如 `22.23.1`）。站点可以提高随包 Pi SDK 要求的最低版本。解释器版本不足时助手无法运行。`worker.local_endpoints` 列出工作区可使用的 http(s) 模型服务地址（默认三个本机回环服务，例如 `http://127.0.0.1:11434/v1`）。`worker.plans.claude-code` 和 `worker.plans.codex` 各有 `command`（可执行文件名，设置了 `DOZO_RA_TOOL_PATH` 时在其中查找，否则在 `PATH` 中查找，也可写绝对路径；默认 `claude` 和 `codex`）和 `accounts`（允许使用该套餐的 DOZO 账户名，默认为空，例如 `["ana"]`）。站点管理员可在 **Research assistant → Settings → Subscription plans** 中向更多账户开放套餐。网关将该选择写入运维覆盖文件 `configs/assistant/plans.local.json`（从 `claude-code` 或 `codex` 映射到账户名列表，例如 `{"codex": ["ana"]}`），发布新版本和备份时都会保留。每次修改须提交管理员打开页面时的修订号，修订号过期则拒绝保存。任一列表列出的账户都可使用该套餐，两个列表都为空即关闭该套餐。已有的配置列表继续有效。每个提供商的 `known` 列表只记录官方公布的模型信息：`id`、可选的 `aliases`、`name`、以词元计的 `window` 或 `null`、取自 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra` 和 `ultracode` 的 `efforts`，以及 `effort_default` 或 `null`。配置中含未知级别、别名与其他模型重名，或在 Claude Code 和 Codex 之外出现 Ultracode 或 Ultra 时，网关拒绝加载。新工作区使用配置中的默认值。以早期 `thinking` 偏好保存的账户设置，在模型列出该级别的位置读作对应 effort。`off` 读作 `none`；模型未列出 `none` 时读作其最低级别。模型未列出相应级别或注册表未描述该模型的位置，沿用提供商的默认值。在密钥记录服务器之前保存的本地密钥，在编辑者之后更换工作区本地服务器时，仍归属当时的本地服务器。每次保存须提交所改作用域的完整设置和修订号。 |

数值训练服务上报可用执行名额。空闲名额共享管理进程的 PID。本机入队事务提交后会唤醒管理进程。即使没有收到通知，管理进程也会按配置的空闲间隔检查 SQLite。出现可认领作业时启动执行进程。完成 CPU 作业后，执行进程最多等待一个心跳周期以复用相邻任务，队列保持空闲就退出。


## 页面布局和实验参数

顶部 **Workcell** 汇集 Spatial 和 Depth camera，**Experiments** 按操作顺序汇集 Simulation、Data 和 Training。先选择需要处理的对象，再在详情中查看编号、文件及来源。窗口位置、是否显示、上次选择属于当前浏览器的偏好。提交时确定的仿真配置、数据版本和训练参数保存在服务端；移动窗口或还原布局不会改变原有实验记录。

[English guide](configuration.en.md) · [整体架构](architecture.zh-CN.md)

### 场景策略与通知参数

在 `configs/simulation/scene-runtime.json` 的 `policy` 中修改参数，每次运行会保存实际采用的配置。例如 `"steps": 32` 表示测试 32 次模型决策。横向比较时要同时查看决策预算。

| 配置项 | 默认值 | 含义与单位 |
| --- | --- | --- |
| task_id（顶层） | roarm.sweep-left-return.v1 | 同时选择已有的左移回位示范生成器、模型指令和评分规则。新增任务需要注册对应的实现。 |
| steps | 16 | 固定长度闭环测试的决策次数，每步读取一张新的原生相机图像。 |
| timeout_s | 600 | 整个策略运行的时限，单位秒。 |
| response_timeout_s | 210 | 单次模型推理的等待上限，含首次加载，单位秒。 |
| max_translation_m | 0.025 | 单次请求平移向量的最大模长，默认 2.5 厘米。 |
| max_rotation_rad | 0.15 | 单次请求旋转向量的最大模长，单位弧度。 |
| max_joint_step_rad | 0.18 | 一次决策中单个机械臂关节允许的最大变化量，随后还会检查机械限位。 |
| orientation_weight_m | 0.12 | 逆运动学求解时的等效力臂，用于权衡姿态误差和位置误差。 |
| ik_damping_m | 0.008 | 逆运动学阻尼。增大数值会减小奇异姿态附近的关节变化。 |
| left_excursion_min_m | 0.015 | 以机械臂初始朝向定义左侧，最大左移至少 15 毫米。 |
| return_error_max_m | 0.008 | 最终末端位置距起点至多 8 毫米。 |

`configs/project/site.json` 的 `ui.notice_duration_ms` 默认为 6000，右上角通知可见 6 秒，允许 1000–3600000 毫秒。`ui.notice_stack_limit` 默认为 3，最多同时保留最近三条，可设 1–10。鼠标悬停或键盘聚焦会暂停倒计时。本浏览器的检查点、基准和设备提示在 **Notifications** 页面的 **This browser** 中选择；运行结束、机器和评审请求按每个账号的[通知偏好](#notification-settings)提醒。`ui.monitor_stale_s` 默认为 4 秒，用于判断遥测是否过期。[项目运维手册](project-operations.zh-CN.md)

顶层 `container_cleanup` 管理执行器异常时的 Isaac 容器清理。`command_timeout_s: 20` 表示每次清理命令最长等待 20 秒，`retry_delay_s: 2` 表示 Docker 暂时不可用时，间隔 2 秒重试。管理进程保留 GPU 租约，直到确认该次运行的容器已经停止。

在 `configs/project/site.json` 的 `spatial_reference` 中，`base_spacing_m: 0.3` 表示可选参考布局的两底座间距为 30 厘米。`base_center_y_m: 0.0` 将中点放在桌面坐标系原点。两项参数均以米为单位。间距须为正数，中点偏移可取任意有限数值。例如，`base_center_y_m: -0.1` 将中点沿 Y 轴负方向平移 10 厘米。这些是估计图层的显示参数，已标定的叠加模型使用实测刚体变换。

## 查看历史主机指标

遥测响应的 `host` 字段显示站点当前配置的主机名。可将 `labels.research` 或 `labels.workcell` 设为包含 1–80 个可打印字符的单行名称，例如 `Training server`。更改名称会保留历史样本和设备 ID。Simulation Computer 面板可切换利用率、网络吞吐、磁盘吞吐和剩余空间。配置工作站后，工作站图表读取该设备自己的归档。点击图上的 **History**，按 Settings 中的时区输入日期与时间，点击 **Show** 即可查看以该时刻结束的时间段。左右箭头按配置中的图表时间跨度翻页。刷新浏览器会自动加载近期样本，缺失的读数与采集服务停机时段在曲线中显示为空缺。

侧边栏 **Hardware status** 摘要、**Hardware → Status** 与现场 **Status** 面板均展示最后一次有效反馈时间。主机状态取自各自的算力上报，设备状态取自 Onboard Computer 遥测，因此各页面对同一主机显示相同状态。遥测读取失败后按逐渐加长的间隔重试，上限为 `ui.insights_poll_ms`，期间图表显示 **Telemetry unavailable · retrying**。**State since** 表示连续观测到当前状态的起点。采集停顿后显示 **Stale** 和上一次记录时间；恢复采集时重新计算连续状态。显示短横线代表尚未记录该设备的时间。点击设备的 **History** 可翻页查看每次状态变化。**Collection resumed** 表示中断后首次重新取得观测，其下方的 **Disconnected** 行标出没有观测的时间段。状态日志和主机样本采用相同的保留期。

每台机器将数据库保存在本机运行目录下的 `var/telemetry/observations.sqlite3`。Jetson 升级时，将随软件提供的 `environment/dozo-task-feed.service` 安装到 `/etc/systemd/system/`，执行 `sudo systemctl daemon-reload` 并重启 `dozo-task-feed`，使服务能在受保护的文件系统中写入归档目录。Jetson 任务服务与研究主机实验网页服务各自启动后台采集，关闭所有浏览器后仍会运行。归档从首次安装此功能开始。SQLite 在同一事务中保存一次测量及其设备状态。即使早期原始样本已按保留期清理，每台设备最后一次已知的反馈时间仍会保留。

登录研究主机后，通过 `GET /api/telemetry` 读取 Jetson 遥测，通过 `GET /api/sim/telemetry` 读取研究主机遥测。例如，`?seconds=3600&before=1795600000` 查询该 Unix 时间戳之前的一小时。若返回 `has_more: true`，保留 `before` 和 `seconds`，再加上 `after=<last-sample-time-on-previous-page>` 读取下一页。`?status_only=1` 仅读取当前设备状态。使用 `?device=arm_B&limit=8`（Jetson）或 `?device=research&limit=8`（研究主机）可查询近期状态变化；加上 `before=<earliest-event-time-on-page>` 继续往前翻页。未采集时段没有样本，无法读取的数值保留为 JSON `null`。

## 工作区资源存储

研究主机将资源归属、上传文件和资源管理操作记录保存在 `var/dozo/access/resources.sqlite3`。应与账户库和原生实验归档一起备份。运行中的 SQLite 请使用在线备份，或停服后复制数据库及其 WAL 文件。管理员将历史数据集或检查点分配给工作区之前，需要先分配它引用的输入记录。归档的上传文件继续占用配额，管理员可以永久删除已归档的上传文件来回收空间。

以下参数均在 [resource-access.json](../configs/project/resource-access.json) 中配置。修改后将配置同步到两台主机并重启对应服务。

| 参数 | 默认值 | 作用与示例 |
| --- | ---: | --- |
| `inventory_page_size` | 100 | 每页最多显示 100 条资源。改成 50 后每页最多 50 条，管理员最近资源审计事件也使用相同上限。 |
| `max_upload_bytes` | 16777216 | 单文件上传上限，按字节计算，默认允许上传 12 MiB 的文件。 |
| `workspace_storage_bytes` | 1073741824 | 单个工作区上传文件的总字节上限。活跃与归档文件合计达到 1 GiB 时，先清理空间再上传。 |
| `workspace_file_limit` | 10000 | 单个工作区最多保存的上传文件数，包括空文件和归档文件。 |
| `max_parallel_uploads` | 4 | 研究服务每个进程同时处理的上传数。第 5 个并发上传会收到忙碌响应，可稍后重试。 |

在线资产库使用实验室共享的发布方模型，由管理员安装或注册。保存的场景、实验、训练运行、数据集版本和上传文件按工作区授权。归档改变资源的可见性。已创建的数据集版本保留其当时固定的数据。

管理员可以在工作区之间转移上传文件，目标工作区需要有足够配额。转移后文件 ID 保持不变，下载权限立即更新。原生实验保留在分配的工作区，以维护输入数据和检查点之间的关联。工作区内的活跃及归档资源均已清空后才可停用，停用后其 ID 仍保留。

停用前，系统还会检查工作区的研究登记表、运行记录、批量实验（sweep）和 RSI 研究线。排队中的运行、已归档的研究及关闭 RSI 组件后保留的研究线仍归该工作区所有。保存的仿真模板、世界研究、世界族、标定拟合记录，以及 Arena 榜单、论文、提交和证据也会阻止停用。若 Arena 正在读取来源，请等待任务结束。若工作区先于新记录保存完成停用，网关会拒绝该次提交。停用失败时，成员权限和运行中的任务保持不变。

### 登录与网页服务策略

全新网关会预留管理员账号。首次登录前请在主机控制台设置口令。升级已有网关会保留账号、验证器与旧版设备绑定凭据的登录策略。管理员可在 **Settings → Sign-in policy** 中管理旧版策略。每个账号在 **Account & access** 中开启第二因素认证。[安装设置](site-setup.zh-CN.md)

| 配置项 | 默认值与作用 |
| --- | --- |
| `factory_login_mode` | 默认 `operator_device`。选择 `operator_or_authenticator` 后，其他电脑使用已有旧版设备绑定口令时，还需该账号已绑定的验证器或一枚未用的恢复码。 |
| `password_min_chars`、`password_max_chars` | 新建或修改密码时，长度为 15 至 128 个字符。 |
| `pbkdf2_iterations` | 每个密码用独立盐值执行 600000 轮 PBKDF2-HMAC-SHA256。旧账号成功登录后更新较弱的密码摘要。 |
| `session_lifetime_s`、`remember_lifetime_s`、`session_idle_s` | 依次为 43200、2592000 和 3600 秒。勾选保持登录后，连续空闲一小时也会过期。 |
| `max_sessions_per_account` | 每个账号同时保留 8 个会话，达到上限后，新登录会替换较旧会话。 |
| `login_window_s`、`login_account_attempts`、`login_client_attempts` | 900 秒内，每个账号最多失败 8 次，每个连接来源最多 30 次。密码正确后请求验证码的步骤仅计入来源限额。 |
| `audit_retention_days` | 账号及登录事件保留 90 天。 |
| `mfa_enrollment_s`、`recovery_code_count` | 600 秒内完成验证器绑定，每次绑定生成 8 个一次性恢复码。 |
| `http_max_connections`、`http_read_timeout_s` | 每个监听端口允许并发 96 个请求，套接字空闲 30 秒超时。达到并发上限时，研究网关在选择协议前关闭新连接。客户端应间隔一段时间后重试，并逐步延长间隔。 |

## 组件接入与状态判断

`arms.supply_voltage_range_v` 指定网页判断机械臂供电所使用的额定电压区间，RoArm-M3 使用 [7, 12.6] V。`ui.monitor_confirmation_samples` 指定确认状态变化的连续观测次数，默认 2。连续过期才确认中断，恢复时要求收到有新时间戳的观测。Hugging Face 导入、推理运行时、外部传感器分别有统一的项目配置。[接入与配置](integrations.zh-CN.md)

### 运行历史索引

网关监听仿真归档和顶层运行日志。历史页按 `ui.library_poll_ms` 轮询，默认 30000 毫秒。`ui.history_reconcile_s` 默认 300 秒，控制完整复查的间隔，用于补上可能遗漏的文件系统事件。内容未变时，网关复用当前用户和工作区的查询版本。集成程序可请求 `GET /api/runs/library?limit=25`，用响应中的 `next_cursor` 查询下一页。访问范围或版本变化使游标失效时，从第一页重新获取。


<a id="hardware-library-settings"></a>

## 硬件库参数

研究网关首次提供硬件库时读取 `configs/project/hardware-library.json`，修改后重启网关生效。限制只作用于新的上传和导入，已保存的模型包和条目不受影响。

| 参数 | 默认值与示例 |
| --- | --- |
| `upload_bytes` | 单个 .zip 上传最大 134,217,728 字节（128 MB）。此路径不受全站 `max_upload_bytes` 限制。 |
| `package_bytes`、`package_files` | 解压后的模型包最多 268,435,456 字节、2,000 个文件。一台使用 STL 网格的六轴机械臂通常为 2 到 20 MB，少于 20 个文件。 |
| `import_files` | 从链接来源导入一次最多复制所选目录中 400 个支持的文件。小型单模型仓库可直接选择根目录。 |
| `draft_retention_s`、`draft_sweep_s` | 单位为秒，均为正整数。未保存到型号的草稿默认保留 86,400 秒（24 小时），网关每隔 3,600 秒及硬件库写入后检查一次。若要保留三天，设为 259,200。已绑定到任何历史型号版本的文件均保留，管理员可经 `GET /api/hardware/library/packages` 查看草稿和保留版本。`unclassified` 列出没有生命周期记录的模型包，包括升级前遗留的文件。清理过程保留这些文件，供人工核对。 |
| `network_timeout_s`、`max_metadata_bytes` | 每次访问 GitHub 或 Hugging Face 的超时为 30 秒；仓库文件列表最大 16,777,216 字节。 |
| `kinds` | 各硬件类别下可选的类型。键必须与 `web/hardware_registry.py` 中的类别一致，例如 `"Camera": ["Depth camera", "RGB camera", "Event camera"]`。删除某个类型不会改动已保存的条目，编辑条目时再选一个列出的类型。 |
| `file_suffixes` | 模型包接受的文件类型，例如 `.urdf`、`.stl`、`.dae`、`.glb`、`.usd`。LICENSE、NOTICE、README 始终接受，可执行代码一律拒绝。 |
| `suggested_sources` | Sources 页上的一键链接，每项包含 `kind`（`github` 或 `huggingface`）、`repository`、`label`、`formats`。手动链接 Hugging Face 数据集时在仓库名前加 `datasets/`。**Add to library** 找不到公开库时，提供第一个 GitHub 条目的 **Link …** 按钮。 |
| `catalog_sections` | 把已链接库 README 中的每个目录分组映射为类别和类型，格式为 `[category, type]`，type 可为 `null`。类别须是硬件库类别之一，类型须在该类别的 `kinds` 中或为 `null`。默认覆盖 MuJoCo Menagerie 的全部分组，例如 `"Arms": ["Robot arm", "Arm"]`、`"End-effectors": ["Gripper", null]`。未映射分组下的型号类别和类型为空，由编辑者选择。 |
| `makers` | 把模型文件夹前缀映射为厂商名称，单行文本，最多 80 个字符。前缀须与整个文件夹名或下划线之前的部分一致，最长匹配优先，例如 `"universal_robots": "Universal Robots"` 对应 `universal_robots_ur5e`。没有匹配时厂商为空。 |

模型包保存在 `var/dozo/hardware/packages/<sha256>`，按提交缓存的来源文件列表保存在 `var/dozo/hardware/sources`，库条目与硬件登记表一起保存在账户数据库中。解析后的目录按提交缓存在 `var/dozo/hardware/catalogs`，目录图片（每张最多 2 MiB）按固定摘要缓存在 `var/dozo/hardware/images`。修改 `catalog_sections` 或 `makers` 后，下一次读取目录即生效，已保存的库条目保持原值。[硬件库使用说明](handbook/workcell.zh-CN.md#维护硬件库)

<a id="compute-settings"></a>

## 算力参数

研究网关每次使用时读取 `configs/project/compute.json` 和运维覆盖文件 `configs/project/compute.local.json`，修改对下一次请求生效；`history_minutes` 在网关重启后才作用于机器历史。平台管理员可在 **Compute → Placement rules** 中修改 `night_window` 和 `scheduled`。网关校验结果、比对编辑时打开的版本，然后原子替换 `compute.local.json`，该文件只记录与 `compute.json` 的差异。发布和备份会保留该文件。已注册的机器、密钥、规则以及 GPU 小时账本保存在 `var/dozo/compute/registry.sqlite3`，修改参数不会影响它们。[监控算力与添加机器](compute.zh-CN.md)

| 参数 | 默认值与示例 |
| --- | --- |
| `heartbeat_s` | agent 上报和 Simulation Computer 采样的间隔秒数，默认 2。agent 从每次回复中读取该值，修改后无需重装。机器页面的 **Live** 曲线按此间隔重新读取（最短 2 秒），并画出最近五分钟的每一次上报。 |
| `offline_after_s` | 多少秒未上报后显示 **Not answering**，默认 60。 |
| `join_code_ttl_s` | 加入码有效期（秒），默认 900（15 分钟）。每个加入码只能使用一次。 |
| `history_minutes` | 每台机器在内存中保留的分钟级历史，默认 1440（一天）。 |
| `max_machines`、`max_request_bytes`、`max_processes` | 最多 32 台注册机器，每次 agent 请求最多 65 536 字节，每次上报最多 64 个 GPU 进程。 |
| `recent_jobs_h` | 已结束的任务在 **Queue** 中保留的小时数，默认 24。 |
| `job_silence_s` | 分配到已注册机器的研究运行最多可以多少秒不上报，超过后以 `supervisor_lost` 结束。默认 120，修改后对新分配的运行生效。 |
| `max_upload_bytes` | agent 从已分配的研究运行上传的单个文件上限。默认 4 294 967 296（4 GiB）。 |
| `scheduled` | DOZO 会分配到已注册机器的工作类型。默认 `["studies"]`。目前只能调度 `studies`；设为 `[]` 时研究只在 Simulation Computer 上运行。`accepts` 中的其他类型只做规划记录。可在 **Placement rules** 中修改。 |
| `night_window` | **Nights and weekends** 机器接收新运行的时段，按网关本地时间。默认 `{"start_hour": 20, "end_hour": 8, "weekends": true}`，跨越午夜。小时取 0 到 23 且两者不同。已分配的运行在时段外继续。可在 **Placement rules** 中修改，例如 `{"start_hour": 19, "end_hour": 7, "weekends": false}` 表示每天 19:00–07:00 开放、周末不全天开放。 |
| `usage_retention_days` | **Usage** 保留 GPU 小时记录的天数，默认 400。每次记账会删除在保留期之前结束的运行；调小后，下一分钟删除更早的记录。**Usage** 最多显示 30 天。 |
| `local_disks` | Simulation Computer 上报磁盘用量的路径，例如 `["/", "/lab"]`。DOZO 数据根目录所在的文件系统总是排在第一位，同一文件系统上的多个路径只上报一次。 |
| `kinds`、`accepts` | **Machine label and limits** 从 `kinds` 读取机器标签，**Work** 从 `accepts` 读取工作类型。机器标签本身不授予调度或设备访问权限。 |

<a id="notification-settings"></a>

## 通知参数

研究网关在启动和记录通知时读取 `configs/project/notifications.json`。修改 `watch_s` 后需重启网关生效。通知、已读状态和每个账号的偏好保存在 `var/dozo/notifications/notifications.sqlite3`，修改参数不会影响它们，账号已保存的偏好也不会被新的默认值替换。[查看通知](handbook/workspace.zh-CN.md#查看通知)

| 参数 | 默认值与示例 |
| --- | --- |
| `max_events_per_workspace` | 每个工作区（以及关于机器的平台事件）保留的最新通知条数，默认 500。新通知到达时删除更早的通知。短 sweep 很多的实验室可设为 2000，约保留数周。 |
| `max_age_days` | 通知保留天数，默认 30，至少为 2。在此期限内同一次状态变化不会被重复通知。 |
| `page_size` | 一次列表读取最多返回的通知条数，默认 100。 |
| `watch_s` | 网关检查已结束的训练运行、以及停止响应或恢复响应的机器的间隔秒数，默认 10。机器在 [算力参数](#compute-settings) 的 `offline_after_s` 之后视为停止响应。 |
| `defaults` | 尚未保存偏好的账号使用的默认值。`kinds` 为 `finished`、`failed`、`machine` 和 `review` 分别设置 `app`（工作台打开时显示提示）和 `browser`（标签页在后台时显示系统通知）。`quiet_hours` 用 UTC 的 `HH:MM` 设置 `enabled`、`start` 和 `end`，例如 `{"enabled": true, "start": "22:00", "end": "07:00"}`。免打扰时段内只有失败和停止响应的机器会提醒。 |

<a id="arena-import-settings"></a>

## Arena 榜单导入参数

研究网关启动时读取 `configs/model_arena/imports.json`。下表中的数值为正整数，限制适用于新的请求。调小配额后，已保存的榜单和历史快照仍会保留。

| 参数 | 默认值与示例 |
| --- | --- |
| `max_request_bytes`、`remote_bytes`、`upload_bytes` | 导入表单最多 524,288 字节，远程下载最多 1,048,576 字节，上传的 UTF-8 文件最多 65,536 字节。表单总大小包含字段名和模型映射。 |
| `request_timeout_seconds`、`redirects`、`concurrent_fetches` | 网络请求预算 12 秒，最多允许 3 次重定向，每个网关进程最多并行下载 4 个来源。四个名额均占用时，等待其中一个完成即可重试。 |
| `max_rows`、`max_columns` | 每份来源最多 1,000 行模型和 80 个原始字段，每份榜单选一个模型列和一个成绩列。 |
| `preview_seconds`、`previews_per_workspace` | 预览有效期 900 秒，每个工作区最多保留 12 个预览，过期后可重新读取来源。 |
| `paper_bytes`、`paper_timeout_seconds`、`paper_pages` | arXiv HTML 页面或 PDF 最大 67,108,864 字节，须在 60 秒内下载完成；PDF 最多 80 页。例如，OpenVLA-OFT 论文 PDF 约 27 MB，HTML 版本约 320 KB。读取 PDF 需要在研究主机上安装 PyMuPDF。 |
| `boards_per_workspace`、`snapshot_bytes_per_workspace` | 每个工作区最多 36 份榜单和 536,870,912 字节的历史快照，足以保存若干篇论文 PDF。同一榜单刷新时会复用相同的源文件。调高配额不影响已有榜单。 |
| `example` | 控制预填示例。配置 `source_url` 公共网址、`label` 榜名、协议说明、`model_column` 模型列、`score_column` 成绩列、指标名称、单位和 `higher_is_better` 排序方向。LIBERO 示例采用 `Model` 和 `Average` 两列、单位 `fraction`、排序方向 `true`。 |

网关把个人选列保存于 `var/dozo/arena/preferences.sqlite3`，导入榜单及源文件历史保存在 `var/dozo/arena/leaderboards.sqlite3`。[矩阵和导入操作手册](workbench.zh-CN.md#模型榜model-arena)

`configs/model_arena/matrix.json` 中的 `local_snapshot_seconds`（默认 30）和 `source_refresh_seconds`（默认 86400）为正整数，单位为秒，分别控制本地评测索引和登记来源的刷新间隔。例如 3600 表示每小时检查一次来源。`tracked_models` 把指定登记 ID 加入默认模型列表，初始包含 `openvla`。重启网关后时间设置生效，既有结果及账户偏好保留。

### 工作区仿真任务模板

从侧边栏打开 **Scene editor**，摆放资产、保存场景，再选择引擎和运行模式。在 **Save as a workspace task template** 中为组合命名。物理预览可以选择一个动态盒子，以米为单位设定最终世界坐标 X、Y 或 Z 的合格区间。演示、对照和策略测试可选择已注册的任务与机器人。回到 Simulation 可启动已保存的任务。未安装 MuJoCo Studio 的主机也可以保存 MuJoCo 模板，启用 Studio 后才能启动或重复运行该任务。同名保存会创建新版本。历史运行中的 **Repeat original template revision** 会复用原场景、实验设置和目标。内置抓取和相机示例位于 **Built-in example tasks**。选择 **Open saved composition** 可以在 Scene editor 重新打开、检查和编辑已保存的任务组合。

要复制内置示例，在 **Built-in example tasks** 下选择方法和模型，填写名称并点击 **Save example template**。MuJoCo 示例还支持指定随机种子。示例与自建任务使用同一个工作区模板列表。未安装视觉模型时也可以先保存，配置模型后重新打开并保存新版本。相机示例启动时会重新检查工作区和设备权限。

在 Settings → Research defaults 中，工作区编辑者可以指定数值训练配方、轮数、训练和微调学习率。留空的字段继承站点值。并发修改导致版本过期时，需重新载入。站点上限仍然生效，其他工作区和已有任务保留各自设置。

数值训练表单以当前工作区的有效值初始化。提交后记录站点版本、工作区版本、单次覆盖值以及实际训练参数。API 客户端可向 `POST /api/training/jobs` 提交历史 `workspace_revision`、原数据版本、配方和覆盖值。使用相同请求 ID 重试会返回原作业，新执行使用新的请求 ID。

管理员在 Settings → Gateway & nodes 设置研究节点回收策略，同一节点上的工作区共享它。每次 CPU 作业完成后，工作进程读取保温时长，默认 4 秒，设为 0 可立即退出。Studio 子进程启动时读取断开后的空闲时长，默认 60 秒，最短 1 秒。浏览器首次载入至少有 60 秒建立连接。观看期间保留渲染器，回收后监听器可再启动子进程。两项上限均为 86400 秒。节点仅将这两个时间存入 `var/node-reclamation.json`。
