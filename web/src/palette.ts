/**
 * Picks the colours the widget takes from the album cover: the cover's
 * dominant hue (for the animals) and a dark tint of it (for the background).
 */
export type RGB = [number, number, number];

/** The widget's colours with no cover, or a black-and-white one. */
export const DEFAULT_BG: RGB = [6, 7, 12];

export interface CoverPalette {
  /** Dominant hue in degrees, or null when the cover has no real colour. */
  hue: number | null;
  /** How saturated that colour is, 0..1. */
  saturation: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function rgbToHsv(r: number, g: number, b: number): [h: number, s: number, v: number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : d / max, max];
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

/** Signed difference a - b in degrees, wrapped to -180..180. */
export function hueDelta(a: number, b: number) {
  return ((((a - b) % 360) + 540) % 360) - 180;
}

/**
 * The cover's dominant hue. Pixels vote for their hue weighted by how vivid
 * they are (saturation² × brightness), so a bold red logo on a grey photo
 * still reads as red, while dull and near-black pixels barely count. The best
 * 30° window wins, and its votes are averaged on the colour wheel.
 */
export function analyzeCover(img: HTMLImageElement): CoverPalette {
  const N = 48;
  const canvas = document.createElement("canvas");
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, N, N);
  const data = ctx.getImageData(0, 0, N, N).data;

  const BINS = 36;
  const weight = new Float64Array(BINS);
  const sumX = new Float64Array(BINS);
  const sumY = new Float64Array(BINS);
  const sumSat = new Float64Array(BINS);
  let total = 0;

  for (let i = 0; i < data.length; i += 4) {
    const [h, s, v] = rgbToHsv(data[i], data[i + 1], data[i + 2]);
    if (v < 0.12 || s < 0.12) continue;
    const w = s * s * v;
    const bin = Math.floor((h / 360) * BINS) % BINS;
    const rad = (h * Math.PI) / 180;
    weight[bin] += w;
    sumX[bin] += Math.cos(rad) * w;
    sumY[bin] += Math.sin(rad) * w;
    sumSat[bin] += s * w;
    total += w;
  }

  // Too little colour to call it (black and white, or nearly so).
  if (total / (N * N) < 0.02) return { hue: null, saturation: 0 };

  const at = (b: number) => (b + BINS) % BINS;
  let best = 0;
  let bestWeight = -1;
  for (let b = 0; b < BINS; b++) {
    const w = weight[at(b - 1)] + weight[b] + weight[at(b + 1)];
    if (w > bestWeight) {
      bestWeight = w;
      best = b;
    }
  }

  let x = 0, y = 0, w = 0, sat = 0;
  for (const b of [at(best - 1), best, at(best + 1)]) {
    x += sumX[b];
    y += sumY[b];
    w += weight[b];
    sat += sumSat[b];
  }
  const hue = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return { hue, saturation: w > 0 ? sat / w : 0 };
}

/** A dark, readable background tinted with the cover's colour. */
export function backgroundFor(p: CoverPalette): RGB {
  if (p.hue === null) return DEFAULT_BG;
  return hslToRgb(p.hue, clamp(0.2 + 0.35 * p.saturation, 0.25, 0.5), 0.085);
}

/** The widget's beat-flash colour with no cover colour: Spotify green. */
export const DEFAULT_ACCENT: RGB = [30, 215, 96];

/** A bright, vivid version of the cover's colour for the beat flashes. */
export function accentFor(p: CoverPalette): RGB {
  if (p.hue === null) return DEFAULT_ACCENT;
  return hslToRgb(p.hue, clamp(0.45 + 0.5 * p.saturation, 0.6, 0.9), 0.6);
}

/**
 * Trail colour (click bursts, ripples, glow, footprints): a light, fairly
 * saturated version of the cover's colour, like the pastel trails the animals
 * have by default. Drawn translucent, so it reads as a glow of the cover colour.
 */
export function trailFor(p: CoverPalette): RGB | null {
  if (p.hue === null) return null;
  return hslToRgb(p.hue, clamp(0.4 + 0.5 * p.saturation, 0.55, 0.85), 0.66);
}

/** The hue of an animal's signature colour. */
export function hueOfRGB([r, g, b]: RGB) {
  return rgbToHsv(r, g, b)[0];
}
