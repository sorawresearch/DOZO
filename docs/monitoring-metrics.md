# Operational metrics and trends

The **System utilization** chart combines CPU, GPU, shared RAM and disk busy percentages on the Onboard Computer. The **Simulation Computer utilization** chart has separate curves for CPU, GPU, host RAM and VRAM. Host RAM usage uses MemAvailable. GPU 0 dedicated-memory usage is 100 × used MiB / total MiB from nvidia-smi. Click a legend item to hide or restore that series. Hover for timestamp-aligned values; unavailable readings appear as gaps.

Use **Instruments → Trends** to select a curve. The workbench samples about once per second and keeps up to 120 samples per browser. Each chart has time and value axes, a hover readout and a separate-window action. Read [workbench controls](workbench.en.md) for docking and remote access.

## Reading the connection card

Open **Hardware → Status** to see the last controller reply, the supply reading when available, and the link history. With a fresh reply, **Online** for a RoArm-M3 means its reported supply is within the manufacturer's 7–12.6 V range. **Controller only** means the controller reports 0 V. **Power unverified** means the feedback includes no usable voltage. **Voltage out of range** shows when the reported value is positive and outside the specified range. Controller feedback alone still drives the joint display. Motion requires a separate supervised procedure. [Waveshare RoArm-M3 electrical specifications](https://www.waveshare.com/wiki/RoArm-M3)

The default controller query interval is 0.5 s. The reply expires after 2 s (or two query intervals for slower profiles). Spatial polls the monitor every 650 ms. The workcell archives host and device measurements every 2 s and keeps 30 days of samples. The sidebar checks the latest archive every 2 s and marks the recorder stale after 6 s. Its **Camera & arms** count includes a live camera and arms with fresh feedback and an in-range supply measurement. Open the device history to see controller-link transitions. The voltage recorded with each sample provides the power evidence.

The workcell monitor expires after 4 s without a fresh publication. On Spatial and Depth camera, two consecutive expired checks at the 2.5 s notification interval produce one alert for an ongoing outage. Two advancing fresh publications confirm recovery. Navigation and an already-offline monitor on startup stay quiet. Freshness uses the source clock and elapsed browser time.

## Measurements

| Display | Source and interpretation |
| --- | --- |
| Capture / Publish / displayed FPS | Native capture and saved-image rates come from Onboard Computer counters. Each live image shows the frame rate decoded by this browser. |
| Valid depth pixels (%) | Latest valid-pixel fraction from native camera capture. Missing/stale camera data stays unavailable. |
| Native depth-frame gaps per second | Difference of the SDK's cumulative frame-number-gap counter. It records gaps, not a diagnosed transport failure rate. The total is retained in the summary. |
| Arm feedback received (Hz) | Received valid `T1051` packets per second, separately for A and B. A firmware stream and B query replies can have different rates. |
| Feedback age / online state | Time since the latest valid six-joint controller reply. A fresh controller can continue reporting joint values over USB after the servo supply is switched off. |
| Six joint-angle trends per arm | Raw measured `b,s,e,t,r,g`, converted from radians to degrees. These are not commanded angles, velocity estimates, or end-effector calibration. |
| Supply voltage | Firmware `v / 100` volts, per official M3 source. A's older feedback currently omits this field, so it shows N/A. Missing/stale voltage is never replaced by zero or a nominal value. |
| Onboard Computer CPU / RAM | Aggregate CPU tick differences from `/proc/stat`; RAM pressure as `1−MemAvailable/MemTotal` from `/proc/meminfo`. These describe the host, not just the monitor process. |
| CPU/GPU/SoC thermal readings | Available `/sys/class/thermal/thermal_zone*/{type,temp}` zones with their native names. Temperatures are converted from millidegrees Celsius. Missing zones show N/A. |
| Camera age, cloud size | Server-side file freshness and current measured cloud vertex count; neither is browser end-to-end latency. |
| GPU utilization and clock | Tegra GA10B engine load from sysfs (0–1000 converted to percent) and current devfreq clock in MHz. Orin uses shared host RAM. |
| RAM and swap | Available RAM and used swap in GiB from Linux meminfo, alongside RAM usage as a percent. |
| Network receive and transmit | MiB/s on the lowest-metric IPv4 default route, currently wlan0. Linux interface byte counter differences exclude duplicate overlay traffic. Changing interfaces or resetting counters starts a fresh baseline. |
| Disk read/write and busy time | Linux block device backing the experiment directory, currently mmcblk0p1. Read/write sectors of 512 bytes yield MiB/s. Busy time is the fraction of the sampling interval spent serving I/O. Activity includes all users of that device. |
| Storage headroom | GiB available to an unprivileged process at the experiment directory, using statvfs. |
| Thermals | CPU, GPU and peak SoC temperature trends in °C. Board power is unavailable to the monitor account on this installation. |
