# Live arm and camera monitor

Open the [workbench and depth camera guide](workbench.en.md) for navigation, capture modes, window controls, software versions and build paths. The camera maintains aligned RGB/depth and a measured point cloud. The telemetry collector queries both USB serial ports at 115200 baud. Each port uses exclusive ownership and a five-second wait after opening. By default it sends the read-only T=105 command every half second. Arm B is camera left and Arm A is camera right. The native camera executable and the collector have independent services.

## Daily operation

```bash
sudo systemctl restart dozo-camera dozo-monitor
systemctl status dozo-camera dozo-monitor --no-pager
journalctl -u dozo-camera -u dozo-monitor -n 80 --no-pager
journalctl -u dozo-camera -u dozo-monitor -f
```

Release devices before running a separate camera/SDK/control program:

```bash
sudo systemctl stop dozo-camera dozo-monitor
# Run the independent program, then restore monitoring.
sudo systemctl start dozo-camera dozo-monitor
```

Two independent programs must not read/write the same serial port. Future simultaneous control/monitoring should have one backend own the port and publish telemetry. The current monitor does not provide a motion API.

```bash
sudo systemctl disable --now dozo-camera dozo-monitor
# Restore automatic startup:
sudo systemctl enable --now dozo-camera dozo-monitor
```

Camera failures trigger service restart. Serial disconnection triggers reconnect attempts. An exclusively occupied port is reported rather than taken from another program. A USB device listing orHTTP 200 alone does not prove valid arm feedback. See [deployment](deployment.md) for source synchronization and compilation.

## Camera adjustments and observed performance

The earlier source is retained on the Jetson as `src/camera_probe.cpp.pre-live-20261117`. The optional preview-fps argument accepts a positive value up to 30(default 5). The persistent launcher requests 15.

1. Continuous capture uses `captures/monitor`; earlier finite tests remain in `captures/initial-30s` and `captures/live`.
2. Warm-up also aligns depth to color. A fixed publication time grid avoids degrading 15 fps toward 10 fps due to capture jitter.
3. Full JPEG quality is 80 and the smaller remote stream uses 76. Raw depth is lossless 16-bit PNG.
4. Writing raw PNG on every preview initially reduced capture toward 24 fps. When a depth inspector holds a request, continuous mode writes a raw frame on wake and every 15 publications thereafter. It is not necessarily synchronized to an arbitrary latest RGB JPEG; finite capture should be used for quantitative paired-frame recording.
5. Continuous mode overwrites/atomically replaces files instead of writing unbounded frame logs/video. Finite mode retains per-frame CSV with 17-digit timestamps.
6. Status separates capture FPS, publication FPS, native frame-number gaps, and GUI frame counts. Point clouds use native SDK deprojection; details are in the scene guide.

A short earlier window measured 29.9 fps capture/15.0 fps publication. At167.40 seconds, 29.35/14.95 fps and 102 depth-frame gaps were recorded; at 28.54 seconds, 2 gaps. After adding point clouds, a 1580-second snapshot measured 27.71/14.46 fps and 3567 gaps. These are cumulative observed windows, not a zero-loss or constant 30 fps claim. File freshness is not a synchronized browser end-to-end latency measurement.


The live service continues measuring camera health. Its RGB preview, colorized depth, raw-depth sample and point-cloud products have independent eight-second demand windows. Opening a view or taking a snapshot renews its product. A new station publishes an initial cloud for table fitting. Finite diagnostic captures retain their normal evidence. A Jetson release rebuilds the camera executable in the staged candidate when the producer changes, using a C++17 compiler and the installed realsense2 and opencv4 pkg-config files.

## Operational charts

See the [metrics reference](monitoring-metrics.md) and [workbench guide](workbench.en.md).
