# 用照片或视频重建场景

在 Scene editor 打开 World transfer 的观测重建工具。内置示例含六个机位的 MuJoCo 原生 RGB-D 图像，五个机位用于拟合，一个用于留出验证。重建会创建可编辑的场景版本。建立世界族时选择 RoArm-M3 和黄色目标。机械臂基座是预先登记的资产，目标位置和外形来自图像。

在命令行复现实验时，可在项目和研究主机安装目录下的 `examples/reconstruction/tabletop-capture.json` 找到同一份六视角数据。

## 采集自己的照片或视频

1. 下载[标定板](/docs/examples/world-transfer/charuco-board.png)和[采集设置](/docs/examples/world-transfer/charuco-settings.json)。平整打印后，实际测量**完整方格边长**与**黑色标记边长**，按米填入配置。模板为 7 列、5 行，方格 30 mm、标记 22 mm，使用 OpenCV 4×4/1000 字典。
2. 将标定板与物体固定。默认世界 X 朝图纸右侧，Y 朝图纸上方，Z 垂直指向纸外。物体搜索范围、可选支撑面高度和已登记的机械臂基座都用这一坐标系。已测定板到实验室的变换可以写入 `world_from_board`。
3. 用同一台固定焦距、固定分辨率的相机，从不同方位和高度拍约八张清晰照片，或绕物体拍摄一段短视频。每帧至少有十二个可识别的板内角点，物体轮廓尽量完整。按现场光照设置颜色范围，或在已标定的图像包中为每个物体上传逐帧二值遮罩。
4. 上传设置和按顺序排列的 PNG/JPEG，或 MP4/MOV/AVI/MKV/WebM 视频。`video_stride` 是视频每隔多少帧取样，`holdout_every` 为 4 时，每四张有效图像留出一张。平台在拟合照片上估算相机内参，为每一帧估算外参并去畸变，另留部分角点检查重投影误差。
5. 查看重建版本的原图、光学表面和证据。轮廓 IoU 衡量留出照片中前景的重合度。若有对齐深度，深度 MAE 表示可见表面的平均绝对误差，单位为米。碰撞长方体有单列 IoU。抓取能力仍需在模拟器或真机中单独验证。可下载 OBJ 和 USDA。

可下载[合成标定视频](/docs/examples/world-transfer/charuco-demo.avi)与[专用设置](/docs/examples/world-transfer/charuco-demo-settings.json)，设置抽帧步长为 1、留出间隔为 4。这八个机位用于验证实际的角点检测和相机估计，采集记录明确标为仿真。

## 参数与单位

| 参数 | 含义与例子 |
| --- | --- |
| `origin`、`source` | 实拍使用 `measured`，仿真使用 `simulated`。在模板留空的 `source` 中填写采集日期、设备与来源或数据集链接。重建记录会保存这个说明。 |
| `objects[].asset_id`、`id` | 选择已登记的刚体或支撑面作为碰撞体，并指定唯一实例名，如 `cube` 和 `yellow`。显示使用重建表面。 |
| `bounds_m`、`voxel_m` | 米制搜索区域的 XYZ 最小、最大角点，以及体素边长，例如 0.002 m。应留够余量，检查是否触碰搜索边界。 |
| `segmentation` | 8 位 RGB 上下界，例如黄色的 `[140,100,0]` 至 `[255,255,100]`。也可在已标定数据包每一帧的 `masks[object_id]` 中放与原图同尺寸的灰度 PNG 遮罩。 |
| `support_z_m`、`anchors` | 可选的实测支撑面高度及已知物体位姿。机械臂基座尚未标定时，可在登记基座后再加入。 |
| `intrinsics`、`world_from_color` | 去畸变彩色图像使用以像素为单位的 3×3 内参和从相机到世界的 4×4 刚体变换。相机 XYZ 依次向右、向下、向前，长度用米。对齐的 16 位深度表示沿光轴的距离，单位倍率由 `depth_unit_m` 指定。 |
| `video_stride`、`holdout_every` | 默认每 20 帧取一帧，每 4 张有效图片留出一张。视角需要产生平移视差。 |

### 使用公开实拍数据复现

从 [Middlebury 数据集](https://vision.middlebury.edu/mview/data/)下载 [TempleSparseRing 压缩包](https://vision.middlebury.edu/mview/data/data/templeSparseRing.zip)。解压后，在安装 NumPy、SciPy 和 Pillow 的仓库环境运行以下命令。程序使用公开的相机参数和照片，将整个坐标系的 Z 固定上移 0.15 m 以便在编辑器地面上方展示。基准提供的激光扫描和物体包围盒未参与拟合。

```sh
python examples/reconstruction/middlebury_temple.py templeSparseRing temple.json
python -m dozo.scenes.reconstruct_cli fit temple.json temple-result
```

离线处理视频时，安装 `examples/reconstruction/requirements.txt` 中的 OpenCV 以及 NumPy、Pillow，再运行 `python -m dozo.scenes.reconstruct_cli prepare settings.json capture.json clip.mp4 --video-stride 20 --holdout-every 4`。把输出 JSON 上传至重建工具，并自行保存原始视频。

单次上传上限为 16 MiB。大文件可离线取样或缩小分辨率，同时调整相机内参。重建版本保存拟合和验证图像、来源摘要、证据及表面网格。直接上传视频时，平台另存原始媒体及其 SHA-256。原始文件与网格均受工作区权限管理。光学表面只保留标定轮廓和可选的可见深度所约束的形状。隐藏的凹面、不可见材质、质量和摩擦仍需补充测量。
