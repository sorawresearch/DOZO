# 实时监控指标与趋势图

**System utilization** 同图显示 Onboard Computer 的 CPU、GPU、共享内存和磁盘忙碌占比。**Simulation Computer utilization** 分别显示 Simulation Computer 的 CPU、GPU、主机内存和独立显存。主机内存根据 MemAvailable 计算；显存按 nvidia-smi 返回的 GPU 0 已用 MiB / 总 MiB × 100 计算。点图例切换单条曲线，悬停查看同一采样时刻的读数。缺失的读数留空。

在 **Instruments → Trends** 选择指标。浏览器保留最近最多 120 个样本，约每秒采样一次。各曲线均有时间轴、数值轴、悬停读数和独立窗口入口。操作方法见[工作台手册](workbench.zh-CN.md)。

## 如何看设备状态

打开 **Hardware → Status** 可以查看最近一条控制板回复、供电电压和通信历史。RoArm-M3 有新鲜反馈时，**Online** 表示报告的供电电压在厂家规定的 7–12.6 V 范围内。**Controller only** 表示控制板报告 0 V。**Power unverified** 表示当前反馈没有可用的电压读数。**Voltage out of range** 表示读数为正且超出规定范围。三维画面仍可显示控制板上报的关节姿态，实际运动另有现场确认流程。[Waveshare RoArm-M3 官方规格](https://www.waveshare.com/wiki/RoArm-M3)

默认每 0.5 秒查询一次控制板，反馈超过 2 秒即失效。对慢速配置，失效窗口取 2 秒和两倍查询间隔中的较大值。Spatial 每 650 毫秒读取一次监控。工作站每 2 秒保存一次主机与设备指标，保留 30 天。侧栏每 2 秒读取归档，超过 6 秒没有新的归档记录就显示 **Stale**。**Camera & arms** 统计有画面的相机以及反馈有效且供电电压在范围内的机械臂。历史记录保留控制板通信变化，供电证据可在对应的指标样本中查看。

监控服务超过 4 秒没有新数据即过期。Spatial 和 Depth camera 每 2.5 秒检查一次通知，连续两次判定过期后，同一次中断只提示一次。连续两次收到时间戳推进的新数据才提示恢复。页面初次打开时已离线、或在中断期间切换页面，均不会产生新的掉线提示。时效计算采用数据源时钟和浏览器实际经过的时间。

## 指标定义

| 页面指标 | 数据来源及含义 |
| --- | --- |
| Capture / Publish / displayed FPS | 前两项来自 Onboard Computer 原生计数器，每路图像角标显示本浏览器实际解码帧率。 |
| Valid depth pixels (%) | 相机最新深度有效像素比例；相机离线或数据缺失时显示不可用。 |
| Native depth-frame gaps per second | SDK累计帧编号间隙的每秒增量，同时保留累计值。不能直接把它称作已确定原因的网络丢包率。 |
| Arm feedback received (Hz) | A、B各自每秒收到的有效T1051反馈包数。A的固件推流与B的查询回复速率可能不同，不要求两台数值相同。 |
| Feedback age / online state | 距最近一次有效六关节回复的时间。舵机供电断开后，USB 供电的控制板仍可持续上报关节数值。 |
| Six joint-angle trends per arm | 每臂六个原始反馈关节b、s、e、t、r、g，由弧度换为度。不是目标指令、速度估计或末端位置标定。 |
| Supply voltage | 按官方M3固件定义将v除以100得到伏特。A当前旧反馈没有v字段，因此显示N/A；缺失或过期数据不替换成0或额定电压。 |
| Onboard Computer CPU / RAM | CPU来自/proc/stat累计时间差分；内存使用比例为1−MemAvailable/MemTotal。它们反映整机，不是单独监控进程。 |
| CPU / GPU / SoC thermal readings | 读取/sys/class/thermal中实际存在的对应热区，保留其原始名称，毫摄氏度换为摄氏度。没有读数时显示N/A。 |
| Camera age, cloud size | 服务端文件新鲜度和当前点云点数，不能当作浏览器端到端延迟。 |
| GPU 占用与时钟 | GA10B 的 sysfs 负载计数 0–1000 换算为百分比，devfreq 当前频率换算为 MHz。Orin 与 CPU 共享物理内存。 |
| 内存与交换区 | Linux meminfo 的可用 RAM、已用交换区容量（GiB），另有 RAM 使用百分比。 |
| 网络收发 | 最低路由代价的默认 IPv4 出口，当前为 wlan0。收发字节差分为 MiB/s，避免和 Tailscale 重复计数。换接口或计数器复位后重新建立基线。 |
| 磁盘读写与忙碌率 | 由实验目录确定块设备，当前为 mmcblk0p1。每扇区 512 字节，读写换算为 MiB/s；忙碌率来自块设备 I/O 活跃毫秒数占采样间隔的比例。包含其他进程对该分区的访问。 |
| 磁盘剩余空间 | statvfs 读取实验目录对普通用户可用的 GiB。 |
| 温度 | 绘制 CPU、GPU、SoC 最高温度（°C）。此机监控账户无法读取板级功耗。 |
