// Seeded augmentation draws, shared by the preview tiles and the pair check.
import type { AugmentRecipe } from "../api";

/** mulberry32: a small deterministic PRNG. Same seed, same draws. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function gaussian(next: () => number) {
  return Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
}

export type Draw = {
  scale: number;
  fx: number;
  fy: number;
  dx: number;
  dy: number;
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  sigma: number;
  stride: number;
  paraphrase: number | null;
  noiseSeed: number;
  actionNoise: (values: number[], gripper: boolean[]) => number[];
};

/** Copy `copy` (1-based) of one transition. Every camera in a transition shares the draw. */
export function draw(recipe: AugmentRecipe, copy: number): Draw {
  const next = rng((recipe.seed + Math.imul(copy, 0x9e3779b9)) >>> 0);
  const { crop, color_jitter: jitter, camera_shift: shift, noise } = recipe.image;
  const scale = crop.enabled ? crop.min_scale + next() * (1 - crop.min_scale) : 1;
  const fx = next() * (1 - scale),
    fy = next() * (1 - scale);
  const px = shift.enabled ? shift.pixels : 0;
  const dx = Math.round((next() * 2 - 1) * px),
    dy = Math.round((next() * 2 - 1) * px);
  const j = (range: number) => (jitter.enabled ? 1 + (next() * 2 - 1) * range : (next(), 1));
  const brightness = j(jitter.strength),
    contrast = j(jitter.strength),
    saturation = j(jitter.strength);
  const hue = jitter.enabled ? (next() * 2 - 1) * jitter.hue : (next(), 0);
  const stride = recipe.trajectory.temporal_stride.enabled
    ? 1 + Math.floor(next() * recipe.trajectory.temporal_stride.max_stride)
    : (next(), 1);
  const variants = recipe.language.paraphrase.variants;
  const paraphrase = recipe.language.paraphrase.enabled && variants.length ? Math.floor(next() * variants.length) : (next(), null);
  const noiseSeed = Math.floor(next() * 2 ** 31);
  const actionSeed = Math.floor(next() * 2 ** 31);
  return {
    scale,
    fx,
    fy,
    dx,
    dy,
    brightness,
    contrast,
    saturation,
    hue,
    sigma: noise.enabled ? noise.sigma : 0,
    stride,
    paraphrase,
    noiseSeed,
    actionNoise: (values, gripper) => {
      const n = rng(actionSeed);
      const sigma = recipe.trajectory.action_noise.enabled ? recipe.trajectory.action_noise.sigma : 0;
      return values.map((v, i) => (gripper[i] || !sigma ? v : v + sigma * gaussian(n)));
    },
  };
}

const signed = (v: number, digits = 2) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(digits);

export function caption(d: Draw, recipe: AugmentRecipe) {
  const parts: string[] = [];
  if (recipe.image.crop.enabled) parts.push("crop " + d.scale.toFixed(2));
  if (recipe.image.camera_shift.enabled) parts.push("shift " + signed(d.dx, 0) + ", " + signed(d.dy, 0) + " px");
  if (recipe.image.color_jitter.enabled)
    parts.push(
      "bright " + signed(d.brightness - 1),
      "contrast " + signed(d.contrast - 1),
      "sat " + signed(d.saturation - 1),
      "hue " + signed(d.hue),
    );
  if (d.sigma) parts.push("noise σ " + d.sigma);
  return parts.join(" · ") || "no image change";
}

/** Render one augmented copy of a loaded image into a canvas of the same aspect. */
export function paint(canvas: HTMLCanvasElement, image: CanvasImageSource & { naturalWidth: number; naturalHeight: number }, d: Draw | null) {
  const iw = image.naturalWidth,
    ih = image.naturalHeight;
  const W = Math.min(320, iw),
    H = Math.round((W * ih) / iw);
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (!d) return ctx.drawImage(image, 0, 0, W, H);
  ctx.filter = `brightness(${d.brightness}) contrast(${d.contrast}) saturate(${d.saturation}) hue-rotate(${d.hue * 360}deg)`;
  // Shift is in source pixels; scale it to the tile.
  ctx.drawImage(image, d.fx * iw, d.fy * ih, d.scale * iw, d.scale * ih, (d.dx * W) / iw, (d.dy * H) / ih, W, H);
  ctx.filter = "none";
  if (d.sigma) {
    const pixels = ctx.getImageData(0, 0, W, H);
    const n = rng(d.noiseSeed);
    for (let i = 0; i < pixels.data.length; i += 4)
      for (let c = 0; c < 3; c++) pixels.data[i + c] += 255 * d.sigma * gaussian(n);
    ctx.putImageData(pixels, 0, 0);
  }
}
