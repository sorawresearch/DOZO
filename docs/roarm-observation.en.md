# Workcell observations and calibration

Register an instance in the hardware library, configure its sensor or serial binding and enable observation in **Spatial**. Driver-specific channel IDs identify the connected hardware. Validate the tool definition, calibrated frames and independent feedback before using physical coordinates. Record the sensor timestamp, measured pose and calibration revision. [Station commissioning](physical-station.en.md) · [Workbench](workbench.en.md)

### Calibrate Arm A in the workbench

Open **Depth camera → Arm A calibration**. Workcell viewers can inspect saved sessions. Workcell editors and administrators can start a draft and capture observations. Name the draft and identify either a visible point coincident with the reported tool center or a marker whose offset to the tool center you have measured in arm-base millimeters. The measured-offset workflow requires the same tilt, roll and jaw opening throughout.

With the camera and base fixed, have the on-site operator position the stationary arm for each measurement. Select **Capture stationary pose**, mark the landmark in the frozen image, then **Save landmark**. The Simulation Computer archives both RGB-D exposures, matching controller reports and the annotation. Complete six distinct fit poses with 3D coverage and two independent holdouts. Retaking a fit pose invalidates existing holdouts. Reopen a session to resume a pending capture or review residuals.

Select the **workcell** workspace to view or download its measurements and accepted transforms with a viewer or editor grant. Each write checks the current grant again before publishing. Switching workspace or losing editor access during acquisition discards that acquisition and preserves the previous draft.

The maximum fit error must be at most 5 mm and the maximum held-out error at most 8 mm. A platform administrator can then **Accept measured transform**. Download the pose pairs for the offline `--pairs` workflow or the accepted optical-to-base transform for review. Acceptance records this mounting arrangement; hardware deployment is a separate operation. Sessions and measurements are stored on the research host under `var/dozo/calibrations/`.

**Spatial → Controls** lets a platform administrator request a right-wrist test, withdraw it while pending or preparing, and review recorded results. On the active Onboard Computer desktop, select **Review on this station** to open the native reviewer, or run the request-specific **On-site command** in a local terminal. The operator checks clearance around both arms, remains beside the power cutoff and enters `PROBE A` to release one request. The local supervisor checks fresh feedback and reopens both serial ports during preparation and cleanup. Requests expire after five minutes. **Download feedback** exports the recorded JSONL when available.
