# Live arm and camera monitor

Open the [workbench and depth camera guide](workbench.en.md) for navigation, capture modes, window controls, software versions and build paths. The camera maintains aligned RGB/depth and a measured point cloud. The telemetry collector queries both USB serial ports at 115200 baud. Each port uses exclusive ownership and a five-second wait after opening. By default it sends the read-only T=105 command every half second. The site profile labels each arm's position relative to the camera. The native camera executable and the collector have independent services.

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

Two independent programs must not read or write the same serial port. The monitor is read-only and provides no motion API.

```bash
sudo systemctl disable --now dozo-camera dozo-monitor
# Restore automatic startup:
sudo systemctl enable --now dozo-camera dozo-monitor
```

Camera failures trigger service restart. Serial disconnection triggers reconnect attempts. An exclusively occupied port is reported rather than taken from another program. A USB device listing or HTTP 200 alone does not prove valid arm feedback. See [deployment](deployment.md) for source synchronization and compilation.

## Camera behaviour

The optional preview-fps argument accepts a positive value up to 30 (default 5). The persistent launcher requests 15.

1. Continuous capture writes to `captures/monitor`. Warm-up aligns depth to color, and a fixed publication time grid keeps the preview rate steady under capture jitter.
2. Full JPEG quality is 80 and the smaller remote stream uses 76. Raw depth is lossless 16-bit PNG.
3. While a depth inspector holds a request, continuous mode writes a raw depth frame on wake and every 15 publications thereafter. That frame is not necessarily paired with the latest RGB JPEG, so use finite capture for quantitative paired-frame recording.
4. Continuous mode atomically replaces its files instead of writing unbounded frame logs or video. Finite mode keeps a per-frame CSV with 17-digit timestamps.
5. Status separates capture FPS, publication FPS, native frame-number gaps and GUI frame counts. Point clouds use native SDK deprojection; details are in the scene guide.
6. The RGB preview, colorized depth, raw-depth sample and point-cloud products have independent eight-second demand windows. Opening a view or taking a snapshot renews its product. A new station publishes an initial cloud for table fitting.
7. A station release rebuilds the camera executable when its source changes, using a C++17 compiler and the installed realsense2 and opencv4 pkg-config files.

## Operational charts

See the [metrics reference](monitoring-metrics.md) and [workbench guide](workbench.en.md).
