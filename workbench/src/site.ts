type NodeAddress = { host: string; port: number; tunnel_port: number };
type WorkcellDeviceId = "workcell" | "camera" | "arm_A" | "arm_B";
type Site = {
  labels?: Record<"research" | "workcell" | "camera" | "arm_A" | "arm_B", string>;
  role: "research" | "workcell";
  revision: string;
  arm_feedback_stale_s: number;
  arm_supply_voltage_range_v: [number, number];
  studio_port: number;
  research_components?: Record<"studio" | "usd" | "assistant" | "astra" | "rsi", boolean>;
  /** The research pages' poll cadences in milliseconds, from the research profile. Absent on older gateways. */
  research_ui?: Record<"versions_poll_ms" | "sources_poll_ms" | "jobs_poll_ms" | "detail_poll_ms", number>;
  workcell_devices?: Record<WorkcellDeviceId, boolean>;
  research: NodeAddress;
  workcell: NodeAddress;
  spatial_reference: { base_spacing_m: number; base_center_y_m: number };
  telemetry: Record<"interval_s" | "retention_s" | "chart_window_s" | "page_size", number>;
  camera: Record<"width" | "height" | "remote_width" | "remote_height" | "publish_fps" | "remote_fps", number>;
  ui: Record<"monitor_poll_ms" | "tasks_poll_ms" | "catalog_poll_ms" | "launch_poll_ms" |
    "library_poll_ms" | "run_poll_ms" | "catalog_preview_ms" | "report_concurrency" | "response_cache_entries" | "response_cache_bytes" | "response_cache_item_bytes" | "telemetry_poll_ms" | "calibration_poll_ms" |
    "insights_poll_ms" | "request_timeout_ms" | "notice_duration_ms" | "notice_stack_limit" | "action_timeout_ms" | "history_page_size" | "monitor_stale_s" | "monitor_confirmation_samples", number>;
};

declare global { interface Window { dozoSite?: Site } }

if (!window.dozoSite) {
  const siteModule = "/workbench/site.js";
  await import(/* @vite-ignore */ siteModule);
}
if (!window.dozoSite) {
  const message = "Site settings could not be loaded. Reload the workbench after restoring the site configuration.";
  const root = document.getElementById("root");
  if (root) root.textContent = message;
  throw new Error(message);
}
export const site = window.dozoSite;

// Older gateways may omit labels while a new workbench is being installed.
export const siteLabels = {
  research: "Simulation Computer", workcell: "Onboard Computer", camera: "Depth camera",
  arm_A: "Arm channel A", arm_B: "Arm channel B", ...site.labels,
};

/** The workcell devices the site profile binds. Older gateways omit the list and keep every device. */
export const configuredDevices: Record<WorkcellDeviceId, boolean> = {
  workcell: true, camera: true, arm_A: true, arm_B: true, ...site.workcell_devices,
};
export const workcellConfigured = configuredDevices.workcell;
