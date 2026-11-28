# 快速入门

DOZO：面向物理人工智能研究的开源平台。这个浏览器工作台是它的操作界面。登录后先选工作区。侧边栏按实验环节组织功能，底部 **User guide** 会打开当前页面对应的章节。可以按主题浏览、全文搜索，也可以切换中英文。

## 平台、研究主机和设备站

```mermaid
flowchart TD
    Browser[Workbench in your browser] --> Gateway[Research host and access gateway]
    Gateway --> Store[Workspace records and artifacts]
    Gateway --> GPU[Simulation and training workers]
    Gateway --> Monitor[Workcell telemetry]
    Monitor --> Sensors[Camera and arm controllers]
    GPU --> Store
```

研究主机负责网页、研究任务和记录。实体工作站上报设备连接状态和采样时间，调试完成后也可以运行部署的试验。即使设备离线，仍可查看已保存的研究结果。仿真机械臂与实体机械臂各自维护状态。

## 从一个场景走完整个实验

```mermaid
flowchart LR
    Scene[Save a scene] --> Record[Record demonstrations]
    Record --> Data[Build a dataset version]
    Data --> Train[Train on selected GPU]
    Train --> Eval[Evaluate a checkpoint]
    Eval --> Review[Review replay and evidence]
    Review --> Station[Deploy on a commissioned station]
```

1. 进入 [Simulation](/workbench/#simulation) 的 Scene Studio，保存场景并记下版本。按[搭建并运行场景](../scene-studio.zh-CN.md)选取资产、仿真器、方法和任务。
2. 录制示范后查看回放和录制状态。在 [Datasets](/workbench/#data) 从合格记录创建数据版本，确认数据划分与动作表示。
3. 在 [Training](/workbench/#training) 选择兼容模型和数据版本，分配 GPU，提交任务并记下任务 ID。打开训练曲线与输出检查点。
4. 在 [Benchmarks](/workbench/#benchmarks) 或 Scene Studio 选择该检查点与兼容评测协议。按相同的场景版本与协议比较结果。判断抓取成功时，应同时检查回放和任务定义的测量结果。
5. 重新打开 [Run history](/workbench/#runs) 和对应训练任务，核对配置、每次尝试、结果和产物文件。[实验记录与回放](../experiment-records.zh-CN.md)说明如何识别缺失或不完整的证据。

需要对比同一策略在多种布局下的表现并管理真机证据时，参阅[世界迁移操作指南](../world-transfer.zh-CN.md)。

## 找到可以引用的结果

在 [Model Arena](/workbench/#arena) 找到模型与评测项目。打开分数来源，核对协议、指标和数据划分。导入论文时保留具体版本、表格或页码。操作见[模型榜单、论文与结果提交](../arena-ingestion.zh-CN.md)。要解释当前页或起草工作区脚本，可以使用[科研助手 RA](../research-assistant.zh-CN.md)。

## 页面无法打开时

无法打开的页面会说明发生了什么、该怎么做，以及哪些数据不受影响。页面旁有一段实验室机械臂的小动画演示当前情况；**Copy details** 会复制地址、时间和错误信息，方便发给管理员。

| 看到的标题 | 含义 | 处理方式 |
| --- | --- | --- |
| **This page isn’t on the table**（404） | 地址不对应任何页面，链接可能已过时。 | 点击 **Go back**，或从侧栏选择页面。 |
| **Workcell access required**（403） | 实时相机和机械臂遥测需要工作站工作区权限。 | 联系工作区编辑者或平台管理员，或打开 **Account & access**。 |
| **This page could not open** | 页面绘制时出错，没有修改任何数据。 | 点击 **Try again**；如果反复出现，把复制的详情发给管理员。 |
| **Your session ended**（401） | 会话已过期，或被管理员退出。自己主动退出时会直接进入登录页。 | 点击 **Sign in again**。 |
| **DOZO can’t reach the Simulation Computer** | 研究网关没有响应，例如正在重启。 | 页面每 15 秒自动重试；点击 **Retry connection** 立即重试。 |

开启“减少动态效果”或设备不支持 WebGL 时，页面显示静态图片而不是动画。管理员可以在任意工作台地址后加 `?error-preview=notFound`、`serverError`、`forbidden`、`offline`、`signedOut` 或 `updating` 查看各个错误页。
