import { joints, type Metric } from "./data";
import { siteLabels } from "./site";

export type Channel<T = Metric> = [string, (m: T) => unknown];
export type Spec<T = Metric> = { name: string; unit: string; channels: Channel<T>[] };
const sys = (label: string, key: string): Channel => [
  label,
  (m) => m.system[key],
];
export const charts: Record<string, Spec> = {
  utilization: {
    name: "System utilization",
    unit: "%",
    channels: [
      sys("CPU", "cpu_percent"),
      sys("GPU", "gpu_percent"),
      sys("Shared RAM", "ram_percent"),
      sys("Disk busy", "disk_busy_percent"),
    ],
  },
  cpu: { name: "CPU load", unit: "%", channels: [sys("CPU", "cpu_percent")] },
  gpu: { name: "GPU load", unit: "%", channels: [sys("GPU", "gpu_percent")] },
  memory: {
    name: "Shared memory",
    unit: "%",
    channels: [sys("Used", "ram_percent")],
  },
  network: {
    name: "Network",
    unit: "MiB/s",
    channels: [sys("Receive", "rx_mib_s"), sys("Transmit", "tx_mib_s")],
  },
  disk: {
    name: "Disk throughput",
    unit: "MiB/s",
    channels: [
      sys("Read", "disk_read_mib_s"),
      sys("Write", "disk_write_mib_s"),
    ],
  },
  storage: {
    name: "Free storage",
    unit: "GiB",
    channels: [sys("Free", "disk_free_gib")],
  },
  camera: {
    name: "Camera throughput",
    unit: "fps",
    channels: [
      ["Capture", (m) => m.rates.capture],
      ["Published", (m) => m.rates.publish],
    ],
  },
  depth: {
    name: "Valid depth",
    unit: "%",
    channels: [["Depth", (m) => m.depth_percent]],
  },
  cloud: {
    name: "Cloud size",
    unit: "pts",
    channels: [["Points", (m) => m.point_count]],
  },
  feedback: {
    name: "Joint feedback rate",
    unit: "Hz",
    channels: [
      ["Arm A", (m) => m.arms?.arm_A?.feedback_hz],
      ["Arm B", (m) => m.arms?.arm_B?.feedback_hz],
    ],
  },
  thermal: {
    name: "Temperatures",
    unit: "°C",
    channels: ["CPU", "GPU", "SoC"].map((key) => [
      key,
      (m) =>
        Object.entries(
          (m.system.temperatures_c as Record<string, number>) ?? {},
        )
          .filter(([name]) => name.toLowerCase().startsWith(key.toLowerCase()))
          .reduce<number | null>(
            (max, [, v]) => (max === null ? v : Math.max(max, v)),
            null,
          ),
    ]),
  },
  age: {
    name: "Sample age",
    unit: "s",
    channels: [
      ["Camera", (m) => m.camera_age_s],
      ["Arm A", (m) => m.arms?.arm_A?.age_s],
      ["Arm B", (m) => m.arms?.arm_B?.age_s],
    ],
  },
  voltage: {
    name: "Supply voltage",
    unit: "V",
    channels: [
      ["Arm A", (m) => m.arms?.arm_A?.voltage_v],
      ["Arm B", (m) => m.arms?.arm_B?.voltage_v],
    ],
  },
  gaps: {
    name: "Depth frame gaps",
    unit: "/s",
    channels: [["Gaps", (m) => m.rates.gaps]],
  },
  clock: {
    name: "GPU frequency",
    unit: "MHz",
    channels: [sys("GPU", "gpu_mhz")],
  },
  capacity: {
    name: "Memory capacity",
    unit: "GiB",
    channels: [
      sys("Available", "ram_available_gib"),
      sys("Swap used", "swap_used_gib"),
    ],
  },
  busy: {
    name: "Storage utilization",
    unit: "%",
    channels: [sys("Busy", "disk_busy_percent")],
  },
  "camera-age": {name:"Camera sample age", unit:"s", channels:[["Camera", row => row.camera_age_s]]},
  ...Object.fromEntries((["arm_A", "arm_B"] as const).flatMap(arm => {
    const label = arm === "arm_A" ? "Arm A" : "Arm B";
    return [
      [arm + "-feedback", {name:label + " feedback rate", unit:"Hz", channels:[[label, (m:Metric) => m.arms?.[arm]?.feedback_hz]]}],
      [arm + "-age", {name:label + " sample age", unit:"s", channels:[[label, (m:Metric) => m.arms?.[arm]?.age_s]]}],
      [arm + "-voltage", {name:label + " supply voltage", unit:"V", channels:[[label, (m:Metric) => m.arms?.[arm]?.voltage_v]]}],
    ];
  })),
  ...Object.fromEntries(
    (["arm_A", "arm_B"] as const).map((arm) => [
      arm,
      {
        name: arm.replace("_", " ") + " joints",
        unit: "°",
        channels: joints.map((key) => [
          key.toUpperCase(),
          (m: Metric) => m.arms?.[arm]?.joints_deg?.[key] ?? null,
        ]),
      },
    ]),
  ),
};
// Mono chart titles in the style of a metric path: a gray group, then the metric.
const paths: Record<string, string> = {
  utilization: "system/utilization",
  cpu: "system/cpu_load",
  gpu: "system/gpu_load",
  memory: "system/shared_memory",
  network: "system/network",
  disk: "system/disk_throughput",
  storage: "system/free_storage",
  thermal: "system/temperatures",
  clock: "system/gpu_frequency",
  capacity: "system/memory_capacity",
  busy: "system/storage_utilization",
  camera: "camera/throughput",
  depth: "camera/valid_depth",
  gaps: "camera/frame_gaps",
  cloud: "sensors/cloud_size",
  feedback: "sensors/joint_feedback_rate",
  age: "sensors/sample_age",
  voltage: "sensors/supply_voltage",
  arm_A: "motion/arm_a_joints",
  arm_B: "motion/arm_b_joints",
};
const shortMetrics: Record<string, string> = {
  cpu: "CPU", gpu: "GPU", memory: "Memory", vram: "VRAM", network: "Network", disk: "Disk",
};

/** Keep the signal visible even when a narrow panel clips the machine name. */
export function ChartPath({ id }: { id: string }) {
  const research = id.startsWith("rtx-");
  if (research || paths[id]?.startsWith("system/")) {
    const key = research ? id.slice(4) : id;
    const metric = key === "utilization" ? "Utilization" : (research ? rtxMetrics : charts)[key].name;
    return (
      <span className="chart-path chart-host-path">
        {shortMetrics[key] ? <>
          <b className="chart-full">{metric}</b>
          <b className="chart-short">{shortMetrics[key]}</b>
        </> : metric}
        <span>{research ? siteLabels.research : siteLabels.workcell}</span>
      </span>
    );
  }
  const path = paths[id] ?? id.replace(/^(arm_[AB]|camera)-/, "$1/");
  const cut = path.lastIndexOf("/") + 1;
  return (
    <span className="chart-path">
      <span>{path.slice(0, cut)}</span>
      {path.slice(cut)}
    </span>
  );
}

export type RtxRow = {
  disk_busy_percent?: number | null;
  time: number;
  rx_mib_s?: number | null; tx_mib_s?: number | null;
  disk_read_mib_s?: number | null; disk_write_mib_s?: number | null; disk_free_gib?: number | null;
  cpu_percent: number | null;
  gpu_percent: number | null;
  ram_percent: number | null;
  vram_percent: number | null;
  vram_used_mib: number | null;
  vram_total_mib: number | null;
};
const rtxSpec: Spec<RtxRow> = {
  name: siteLabels.research + " utilization",
  unit: "%",
  channels: [
    ["CPU", (row) => row.cpu_percent],
    ["GPU", (row) => row.gpu_percent],
    ["Host RAM", (row) => row.ram_percent],
    ["VRAM", (row) => row.vram_percent],
  ],
};

export const rtxMetrics: Record<string, Spec<RtxRow>> = {
  utilization: rtxSpec,
  cpu: {name:"CPU load", unit:"%", channels:[["CPU", row => row.cpu_percent]]},
  gpu: {name:"GPU load", unit:"%", channels:[["GPU", row => row.gpu_percent]]},
  memory: {name:"Memory utilization", unit:"%", channels:[["Host RAM", row => row.ram_percent], ["VRAM", row => row.vram_percent]]},
  vram: {name:"GPU memory", unit:"GiB", channels:[["Used", row => row.vram_used_mib == null ? null : row.vram_used_mib / 1024], ["Total", row => row.vram_total_mib == null ? null : row.vram_total_mib / 1024]]},
  busy: {name:"Storage utilization", unit:"%", channels:[["Disk busy", row => row.disk_busy_percent]]},
  network: {name:"Network throughput", unit:"MiB/s", channels:[["Receive", row => row.rx_mib_s], ["Transmit", row => row.tx_mib_s]]},
  disk: {name:"Disk throughput", unit:"MiB/s", channels:[["Read", row => row.disk_read_mib_s], ["Write", row => row.disk_write_mib_s]]},
  storage: {name:"Free storage", unit:"GiB", channels:[["Free", row => row.disk_free_gib]]},
};
