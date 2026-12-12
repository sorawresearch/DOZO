# Spatial, camera and calibration

## Keep a hardware library

Open **Workcell → Hardware**. The **Library** lists every robot, gripper, sensor and computer model the lab uses, filtered by type, maker, source and model format. Members with workcell access can browse it. Platform administrators add and edit entries.

To add a model, select **Add to library**. **From a public library** opens first. If no public library is linked yet, select **Link MuJoCo Menagerie**. Search by model, maker or group, or narrow the list with a group such as **Arms**, then select a model. DOZO imports its folder at the library's pinned commit and fills in the name, maker, category, type and license from the gallery. Only **Name** and **Category** are required. Maker, type, version, license, tags and description sit under **Optional details**, which opens by itself when any of them has a value.

To add your own model, choose **Upload files** and upload a .zip of the model folder: a URDF, MJCF, glTF or USD file with its meshes, up to 128 MB. The Simulation Computer stores the files by content digest and checks them on arrival. For a URDF it confirms that the file parses, that every mesh reference resolves, and that joints have position, effort and velocity limits, links have mass and collision geometry, and meshes share one scale. A warning such as **Effort and velocity limits** means a simulator may not drive those joints until you fix the description. Then give the model a name and category, and any optional details. The model ID becomes permanent and devices refer to it.

A library card shows a picture when the package has a PNG or JPEG at its top level: the image named like the model's entry file, for example `ur5e.png` beside `ur5e.xml`, or else the first image by name. Otherwise the card shows the category icon. Gallery pictures in the picker come from the linked library at its pinned commit.

Select a card to open its model. Orbit a complete URDF or glTF package in **Shaded**, **Wire** or **Link frames**. URDF joint sliders move the preview only. **Zero pose** resets the preview. The joint table shows angular ranges in degrees and linear travel in metres. For example, a MuJoCo slider with range `0 0.15` travels 0.15 m. A package can contain a MuJoCo description for simulation and a separate glTF for viewing. Include the glTF buffers, images and any referenced model files. The package keeps publisher files, including a root `manifest.json`, alongside a separate DOZO index.

Under **Sources**, link a public GitHub repository or a Hugging Face model or dataset, such as **MuJoCo Menagerie** or **NVIDIA SimReady assets**. Choose **Import** for a folder or **Import repository root** for a repository containing one small model. Each import verifies files at a fixed commit. Replacing the imported files with a local ZIP records **Lab upload** as the source. Earlier saved model revisions retain their original package and provenance for experimental replay. Unused uploads expire after the draft retention period.

Open **Hardware → My devices → Manage inventory** to register each physical unit. Two RoArms can share one model and use different observation sources, such as `arm_A` and `arm_B`. Choose a USB presence source for bus enumeration or an external publisher for timestamped measurements. New custom sources start excluded. Select the unit under **Live in system** and save. **Spatial → Device connections → Device participation** changes the same saved selection.

Choose **Panels** or **Instruments → Trends** to select a monitoring device. **Onboard Computer** and **Simulation Computer** have independent histories. Open a CPU chart for each to compare the two machines side by side. The host selector on a shared metric lets you switch that panel between them. GPU memory on the Simulation Computer is dedicated VRAM. The Jetson reports shared system memory.

Choose the D455 for camera rate or valid depth. Choose an arm for its own measured joints, feedback rate or supply voltage. For a registered sensor, open its readings to see the latest published channels, units and sample time. A USB presence source reports whether the device was detected. A device can remain in the monitoring menu for status and history while its map model and name are hidden by the participation setting.

Spatial loads the model bound to each unit. A position in the workcell frame can come from a measured calibration, a publisher, or **Known workcell placement** in the device editor. Enter position in metres and a unit quaternion in x, y, z, w order. For example, `0.15 0 0.20` and `0 0 0 1` place a fixed sensor 15 cm along x and 20 cm above the origin without rotation. Until a position is known, the map lists the unit as **Position unknown**. A movable model also needs observations of its joints. An included sensor can be awaiting its first sample, reporting, or stale.

The research gateway shares one acquisition request per active upstream. Disabling an instance stops its gateway acquisition or acceptance of new pushes. The installed Jetson has a separate local recorder that runs under its own service configuration. This switch does not set its power or move an arm.

## Choose which devices to monitor

Open **Device connections → Device participation** in the sidebar. An administrator can switch each device on or off in the list and select **Save changes**. Everyone with workcell access sees the saved selection across browsers and workspaces. If another administrator saved a change while you were editing, reload the settings before editing again.

For example, to work with the camera alone, leave **Workcell** and **RealSense D455** included and turn off **Arm A · Right** and **Arm B · Left**. The sidebar now counts one peripheral. The map hides both arms and their labels. DOZO pauses their live feedback and signal alerts. Earlier observations, recordings and calibration records remain available. To resume, include an arm and save. Its online status then depends on fresh joint feedback.

Pausing the Jetson pauses its children together and preserves their individual selections. The research host continues to serve DOZO and its own metrics. Device participation controls gateway monitoring and new actions that require the device. The physical power switches, the Jetson's independent local recorder and any action already running on site remain under on-site control.

A publisher can supply a live position by sending the frame `workcell`, a `position_m` channel in metres with three values, and a `quaternion_xyzw` channel with unit `1` and four values. Joint channels use the URDF joint names and radians or metres. A stale sample keeps its timestamp. You can also open the same settings directly from **Spatial → Layers → Device participation**.

On this lab installation, **Arm A · Right** and **Arm B · Left** use the same pinned RoArm package. **RealSense D455** has a schematic optical-frame housing for positioning and preview. Administrative imports do not assign a measured base pose.

## Check what is live

Open [Spatial](/workbench/#spatial). Check the telemetry timestamp, then read each controller's status separately. An **Offline** marker identifies a device that stopped reporting while the monitor was reachable. **Monitor unavailable** applies to all three devices when the workcell feed expires or cannot be read. A dimmed **Last pose** shows the latest complete joint observation from this visit. **Position unknown** lists an unplaced device at the map edge. Use the panels menu to reopen dismissed instruments. In [Depth camera](/workbench/#depth), inspect the color image and depth for the same subject. Missing depth can appear around reflective surfaces and object edges.

Live charts plot archive capture times. The first sample appears as a point. Each new sample extends the line, including a flat segment when two measurements agree. A gap longer than three sample intervals breaks the line. Hover to read values at a timestamp, or click a legend label to hide one signal. While telemetry is interrupted, the chart keeps the measured line and labels its latest reading **Last measured** with the capture time. If one signal stops reporting, its legend keeps that signal’s last measured value and time. Missing samples leave gaps in the line. Hidden browser tabs catch up from the archive when reopened. The browser’s reduced-motion preference shows the latest segment immediately.

The camera keeps the last decoded image during a brief interruption and labels it **Last frame · Reconnecting**. Switching to a background tab pauses image requests. Opening the Task tab starts reading the experiment log. Opening Trends or a chart subscribes to archived measurements.

A delayed reading leaves the last measured joint angles, image and chart samples on screen. **Last pose** and **Last frame** identify historical evidence. A camera or arm with a known placement stays on the map, including when a status packet omits its geometry. A new measurement updates the existing object. An explicit calibration removal clears its measured placement.

If you enter Spatial during an existing outage, the status shows the available evidence quietly. A **Workcell monitor lost signal** notification requires a healthy stream during this visit, then separate stale or failed requests across the freshness threshold and one request timeout. With the default profile the status becomes stale at four seconds and the earliest notification is at nine seconds. Another alert requires a sustained recovery first. Leaving the physical view dismisses its monitor notification.

## Interpret the map

After walking or dragging to look around, you can return to Spatial or reload the same tab and resume at that viewpoint in your current workspace. Choose **First person** to reset the view or **D455** to look through the calibrated camera.

The point cloud represents the camera view. New joint observations move the corresponding links without changing your viewpoint. Ordinary heartbeats leave the map still. **Measured surfaces** reads new depth captures only while the layer is shown. A dimmed **Last point cloud** is the last successfully received capture. Its label returns to the live point count after fresh depth arrives. The virtual viewpoint only changes your view of the map. Joint feedback supplies the articulated pose, while camera and robot base transforms determine where each model appears in the world. For example, a gripper can show its actual joint angles and still be offset from the yellow cube if the base transform is approximate.

## Collect calibration evidence

**Spatial → Layers → Base calibration** counts each arm in the site profile once. If the site binds only `arm_A`, its calibration reads **1 / 1 calibrated**. A record for `arm_B` alone gives **0 / 1 calibrated**. Pausing live monitoring leaves the configured count unchanged. A dash means the monitor has yet to report calibration. A camera-only site shows **No arms configured**.

Open the Arm A calibration workflow for the color optical frame and right arm base. Identify the tool center point (TCP), the observable marker and its measured offset before recording matched camera and robot observations. Inspect the fit and independent check poses before relying on the transform. If you cannot locate a known physical point, keep the calibration pending. Review frames, timestamps and device identities again after moving a base or camera.
