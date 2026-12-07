/**
 * Album art as coloured ASCII, asciify-style: the cover is averaged down to one
 * colour per character cell, each cell gets a glyph by brightness, drawn in the
 * cell's own colour on the dark background. Framed with +--+ | |.
 *
 * With no cover (stopped, Spotify closed) it draws a spinning ASCII record.
 */
const RAMP = " .'`,:;-~+=*?ox%#&@";
const FRAME = [150, 160, 200];

export class AsciiArt {
  readonly width: number;
  readonly height: number;
  private ctx: CanvasRenderingContext2D;
  /** Per cell: r, g, b (0..255), luminance (0..1). */
  private cells: Float32Array | null = null;
  private lastKey = "";
  private bg = "rgb(6,7,12)";
  /** Beat-flash colour; follows the cover (see palette.ts accentFor). */
  private accent: number[] = [30, 215, 96];

  constructor(
    canvas: HTMLCanvasElement,
    private cols: number,
    private rows: number,
    private cw: number,
    private ch: number,
    private font: string,
  ) {
    // +2 for the frame on each side.
    this.width = (cols + 2) * cw;
    this.height = (rows + 2) * ch;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(this.width * dpr);
    canvas.height = Math.round(this.height * dpr);
    canvas.style.width = `${this.width}px`;
    canvas.style.height = `${this.height}px`;
    this.ctx = canvas.getContext("2d")!;
    this.ctx.scale(dpr, dpr);
  }

  /** Background colour (CSS), follows the cover's tint. */
  setBackground(css: string) {
    if (css === this.bg) return;
    this.bg = css;
    this.lastKey = "";
  }

  /** Colour the frame flashes and the record's label glows on the beat. */
  setAccent(rgb: number[]) {
    if (rgb.every((v, i) => v === this.accent[i])) return;
    this.accent = rgb;
    this.lastKey = "";
  }

  /** null clears back to the record. */
  setImage(img: HTMLImageElement | null) {
    if (!img) {
      this.cells = null;
      this.lastKey = "";
      return;
    }
    // Sample 4×4 points per cell and average them, rather than trusting a
    // single downscale (which aliases badly from 640px to 40px).
    const sub = 4;
    const w = this.cols * sub;
    const h = this.rows * sub;
    const off = document.createElement("canvas");
    off.width = w;
    off.height = h;
    const octx = off.getContext("2d", { willReadFrequently: true })!;
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(img, 0, 0, w, h);
    const data = octx.getImageData(0, 0, w, h).data;

    const cells = new Float32Array(this.cols * this.rows * 4);
    for (let row = 0; row < this.rows; row++) {
      for (let col = 0; col < this.cols; col++) {
        let r = 0, g = 0, b = 0;
        for (let sy = 0; sy < sub; sy++) {
          for (let sx = 0; sx < sub; sx++) {
            const i = ((row * sub + sy) * w + col * sub + sx) * 4;
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
          }
        }
        const n = sub * sub;
        r /= n; g /= n; b /= n;
        const o = (row * this.cols + col) * 4;
        cells[o] = r;
        cells[o + 1] = g;
        cells[o + 2] = b;
        cells[o + 3] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      }
    }
    this.cells = cells;
    this.lastKey = "";
  }

  /** pulse 0..1 brightens and thickens the glyphs on the beat. */
  render(pulse: number, time: number, playing: boolean) {
    // Skip redraws when nothing visible would change.
    const key = this.cells
      ? `img:${Math.round(pulse * 40)}`
      : `rec:${playing ? Math.floor(time * 12) : "still"}:${Math.round(pulse * 40)}`;
    if (key === this.lastKey) return;
    this.lastKey = key;

    const { ctx } = this;
    ctx.fillStyle = this.bg;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.font = this.font;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";

    this.drawFrame(pulse);
    if (this.cells) this.drawCover(pulse);
    else this.drawRecord(time, playing, pulse);
  }

  private drawFrame(pulse: number) {
    const { ctx, cols, rows, cw, ch } = this;
    const mix = (a: number[], b: number[], t: number) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
    const [r, g, b] = mix(FRAME, this.accent, pulse * 0.8);
    ctx.fillStyle = `rgba(${r},${g},${b},${0.45 + 0.4 * pulse})`;
    const put = (c: string, col: number, row: number) => ctx.fillText(c, col * cw + cw / 2, row * ch + ch / 2);
    put("+", 0, 0);
    put("+", cols + 1, 0);
    put("+", 0, rows + 1);
    put("+", cols + 1, rows + 1);
    for (let col = 1; col <= cols; col++) {
      put("-", col, 0);
      put("-", col, rows + 1);
    }
    for (let row = 1; row <= rows; row++) {
      put("|", 0, row);
      put("|", cols + 1, row);
    }
  }

  private drawCover(pulse: number) {
    const { ctx, cols, rows, cw, ch } = this;
    const cells = this.cells!;
    const boost = 1 + 0.35 * pulse;
    const last = RAMP.length - 1;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const o = (row * cols + col) * 4;
        // Keep dark areas faintly textured instead of empty.
        const lum = Math.min(1, 0.06 + cells[o + 3] * boost);
        const glyph = RAMP[Math.min(last, Math.round(lum * last))];
        if (glyph === " ") continue;
        const lift = 1.15 * boost;
        const r = Math.min(255, cells[o] * lift + 18);
        const g = Math.min(255, cells[o + 1] * lift + 18);
        const b = Math.min(255, cells[o + 2] * lift + 22);
        ctx.fillStyle = `rgb(${r | 0},${g | 0},${b | 0})`;
        ctx.fillText(glyph, (col + 1) * cw + cw / 2, (row + 1) * ch + ch / 2);
      }
    }
  }

  private drawRecord(time: number, playing: boolean, pulse: number) {
    const { ctx, cols, rows, cw, ch } = this;
    const cx = cols / 2;
    const cy = rows / 2;
    // Cells are taller than wide; scale so the record comes out round.
    const radius = Math.min(cx, (cy * ch) / cw) * 0.95;
    const spin = playing ? time * 2.2 : 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const dx = col + 0.5 - cx;
        const dy = ((row + 0.5 - cy) * ch) / cw;
        const r = Math.hypot(dx, dy) / radius;
        if (r > 1) continue;
        const x = (col + 1) * cw + cw / 2;
        const y = (row + 1) * ch + ch / 2;
        if (r < 0.08) continue; // spindle hole
        if (r < 0.3) {
          const [ar, ag, ab] = this.accent;
          ctx.fillStyle = `rgba(${ar},${ag},${ab},${0.75 + 0.25 * pulse})`;
          ctx.fillText(r < 0.12 ? "o" : "#", x, y);
          continue;
        }
        const angle = Math.atan2(dy, dx);
        // A highlight sweeping around as it spins, over fine grooves.
        const sheen = Math.max(0, Math.cos(angle * 2 - spin)) ** 6;
        const groove = (Math.sin(r * 70) + 1) / 2;
        const lum = 0.12 + 0.18 * groove + 0.6 * sheen + 0.15 * pulse;
        const glyph = RAMP[Math.min(RAMP.length - 1, Math.round(lum * (RAMP.length - 1)))];
        if (glyph === " ") continue;
        const v = Math.round(60 + 170 * Math.min(1, lum));
        ctx.fillStyle = `rgb(${v},${v + 6},${v + 20})`;
        ctx.fillText(glyph, x, y);
      }
    }
  }
}
