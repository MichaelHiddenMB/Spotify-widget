/**
 * Music-driven choreography for the animals.
 *
 * Each creature gets a slot on a moving figure around the album and chases
 * its point on it, so the flock draws the figure while every species keeps its
 * own way of moving.
 *
 *   - Every species has its own repertoire (cranes fly V formations, crabs
 *     march a box, dragonflies dart from point to point of a star, jellyfish
 *     bloom in and out with the bar…), split into calm, busy and climax sets.
 *   - Each time a figure comes up it's varied (petal count, tilt, how many
 *     trains, which way round…), and recent figures aren't repeated.
 *   - How it reacts to each beat changes every phrase (8 beats): breathing out,
 *     pulling in, odd and even ones swapping, a wave running round, a twist, a surge.
 *   - Laps are timed in beats, and get shorter as the song drives towards its
 *     climax, while the figure opens wider and the hits land harder. Arriving
 *     at the climax (or a drop) breaks straight into a new figure.
 *   - It lets go when the music pauses or goes quiet, so they drift naturally.
 */
import type { Creature, Guide } from "../vendor/ascii-animals/src";
import type { Beat } from "./rhythm";

export type Pattern =
  | "drift"
  | "ring"
  | "counter"
  | "ripple"
  | "eight"
  | "flower"
  | "wings"
  | "spiral"
  | "vee"
  | "chase"
  | "star"
  | "pinwheel"
  | "box"
  | "bloom";

type Tier = "calm" | "busy" | "peak";
type Accent = "breathe" | "contract" | "alternate" | "wave" | "twist" | "surge";
type Repertoire = Record<Tier, Pattern[]>;

/** What each species does, by how intense the music is. */
const REPERTOIRE: Record<string, Repertoire> = {
  butterflies: {
    calm: ["ring", "ripple", "eight", "flower", "bloom"],
    busy: ["flower", "wings", "chase", "counter", "pinwheel"],
    peak: ["spiral", "wings", "pinwheel", "counter", "star"],
  },
  koi: {
    calm: ["chase", "ring", "eight", "ripple"],
    busy: ["chase", "eight", "counter", "flower"],
    peak: ["counter", "spiral", "chase", "pinwheel"],
  },
  jellyfish: {
    calm: ["bloom", "ring", "ripple"],
    busy: ["bloom", "flower", "counter", "eight"],
    peak: ["spiral", "bloom", "pinwheel", "counter"],
  },
  dragonflies: {
    calm: ["star", "ring", "eight", "chase"],
    busy: ["star", "counter", "pinwheel", "chase"],
    peak: ["star", "spiral", "pinwheel", "wings"],
  },
  frogs: {
    calm: ["ring", "box", "star"],
    busy: ["star", "box", "counter", "flower"],
    peak: ["star", "pinwheel", "counter", "spiral"],
  },
  cranes: {
    calm: ["vee", "ring", "eight"],
    busy: ["vee", "wings", "chase", "eight"],
    peak: ["wings", "vee", "spiral", "counter"],
  },
  crabs: {
    calm: ["box", "ring", "counter"],
    busy: ["box", "star", "pinwheel", "counter"],
    peak: ["pinwheel", "star", "box", "spiral"],
  },
};
const DEFAULT_REPERTOIRE = REPERTOIRE.butterflies;

const ACCENTS: Accent[] = ["breathe", "contract", "alternate", "wave", "twist", "surge"];

/** Figures whose tilt is part of the look, so they're never rotated. */
const UPRIGHT = new Set<Pattern>(["wings", "box"]);

const TAU = Math.PI * 2;
const GOLDEN = 0.6180339887;
const frac = (v: number) => v - Math.floor(v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];
const smooth = (t: number) => t * t * (3 - 2 * t);

export interface Stage {
  /** Centre of the shapes (the album), px. */
  cx: number;
  cy: number;
  /** Radii of the unit circle the shapes are drawn on, px. */
  rx: number;
  ry: number;
  /**
   * Wrap the figures round a rounded rectangle instead of a circle, and
   * squeeze them towards it, so they run along the strips beside and below
   * something in the middle (the album) rather than mostly behind it.
   */
  hug?: boolean;
}

export interface MusicState {
  playing: boolean;
  /** 0..1 smoothed loudness. */
  energy: number;
  /** Jumps by each beat's strength, decaying. */
  pulse: number;
  /** Smooth swell with the hits and loudness (see Rhythm.swell). */
  swell: number;
  /** 0 calm → 1 climax, slow-moving (see Rhythm.drive). */
  drive: number;
  /** Seconds per beat. */
  period: number;
  /** 0..1, how fast the kicks are coming, sustained (see Rhythm.fast). */
  fast: number;
}

/** How this outing of a figure is varied. */
interface Variation {
  lobes: number;
  /** Lissajous frequencies, for "eight". */
  lx: number;
  ly: number;
  /** Trains, for "chase"; arms, for "pinwheel"; groups, for "vee". */
  groups: number;
  curl: number;
  /** Star points, and how many it skips per jump. */
  points: number;
  skip: number;
  squash: number;
}

export class Choreographer {
  pattern: Pattern = "drift";
  /** How firmly the flock follows the shape, eased 0..1. */
  weight = 0;
  accent: Accent = "breathe";

  private repertoire = DEFAULT_REPERTOIRE;
  private tier: Tier = "calm";
  private recent: Pattern[] = [];
  private accentBag: Accent[] = [];
  private v: Variation = this.vary("ring", "calm");

  private clock = 0;
  private dir = 1;
  /** Whole-figure tilt and its slow turn. */
  private rot = 0;
  private spin = 0;
  private beatsInPattern = 0;
  private quietFor = 0;
  /** Recent loudness, for spotting drops. */
  private slowEnergy = 0;
  private pulse = 0;
  private drive = 0;
  /** Overall size of the shapes: wider towards the climax, swelling on each hit. */
  private breath = 1;
  private sinceSwitch = 0;
  /** Each creature's last target and how fast it's been moving, for pursuit. */
  private trail = new WeakMap<Creature, { x: number; y: number; t: number; vx: number; vy: number }>();
  /** Counts beats, eased so it glides from one to the next (wings, bloom). */
  private beatCount = 0;
  private beatPos = 0;
  /** Star jumps: every beat at the climax, every other beat before it. */
  private stepCount = 0;
  private stepPos = 0;

  constructor(private stage: Stage) {}

  /** Move the figures to a new stage (they glide over as the animals catch up). */
  setStage(stage: Stage) {
    this.stage = stage;
  }

  /** Use this species' repertoire; takes effect at the next change of figure. */
  setSpecies(key: string) {
    this.repertoire = REPERTOIRE[key] ?? DEFAULT_REPERTOIRE;
    this.recent = [];
    if (this.pattern !== "drift" && !this.allPatterns().includes(this.pattern)) this.switchTo(this.pick());
  }

  /**
   * Once per frame. Returns true when the figure changed on a drop or on
   * reaching the climax, so the caller can add a burst.
   */
  update(dt: number, music: MusicState, beat: Beat): boolean {
    this.pulse = music.pulse;
    this.drive = music.drive;
    // Quiet: the figure draws in toward the album. Towards the climax it opens
    // wide, and every hit swells it outward by how hard it lands.
    this.breath = 0.72 + 0.28 * music.drive + 0.16 * music.swell;
    this.sinceSwitch += dt;
    this.slowEnergy += (music.energy - this.slowEnergy) * (1 - Math.exp(-dt * 0.6));

    // Intensity tier, with some hysteresis so it doesn't flicker on a boundary.
    const d = music.drive;
    const prevTier = this.tier;
    if (this.tier === "calm" && d > 0.42) this.tier = "busy";
    else if (this.tier === "busy" && d > 0.76) this.tier = "peak";
    else if (this.tier === "busy" && d < 0.34) this.tier = "calm";
    else if (this.tier === "peak" && d < 0.66) this.tier = "busy";
    const climbed = tierRank(this.tier) > tierRank(prevTier);

    // Let go when paused or quiet for a while; pick a figure back up when the music does.
    const quiet = !music.playing || music.energy < 0.12;
    this.quietFor = quiet ? this.quietFor + dt : 0;
    let dropped = false;
    if (this.quietFor > 2) {
      this.pattern = "drift";
    } else if (music.playing && this.pattern === "drift" && music.energy > 0.18) {
      this.switchTo(this.pick());
    }

    if (beat.beat) {
      this.beatCount++;
      if (this.beatCount % this.stepEvery() === 0) this.stepCount++;
      // A new phrase: a new way of reacting to the beat.
      if (this.beatCount % 8 === 0) this.accent = this.nextAccent();
    }
    this.beatPos += (this.beatCount - this.beatPos) * (1 - Math.exp(-dt * 9));
    // Star jumps glide over most of the time until the next one rather than snapping across.
    const stepTime = 0.8 * music.period * this.stepEvery();
    this.stepPos = Math.min(this.stepCount, this.stepPos + dt / stepTime);
    if (this.stepCount - this.stepPos > 1) this.stepPos = this.stepCount - 1;

    if (this.pattern !== "drift") {
      // Reaching the climax breaks straight into one of its figures.
      if (climbed && this.tier === "peak" && this.sinceSwitch > 3) {
        this.switchTo(this.pick());
        dropped = true;
      } else if (beat.beat) {
        this.beatsInPattern++;
        const drop = music.energy - this.slowEnergy > 0.28 && this.sinceSwitch > 2;
        // Change on a phrase boundary: every 2-4 bars, sooner when the mood has moved on.
        const offMood = !this.repertoire[this.tier].includes(this.pattern);
        const due = (beat.strong && this.beatsInPattern >= (offMood ? 8 : 16)) || this.beatsInPattern >= 32;
        if (drop || due) {
          this.switchTo(this.pick(drop));
          dropped = drop;
        }
      }
    }

    // Ease in and out of following the figure.
    const target = this.pattern === "drift" ? 0 : 1;
    this.weight += (target - this.weight) * (1 - Math.exp(-dt * (target ? 0.9 : 1.5)));

    // One lap takes ~26 beats when calm, down to ~9 at the climax, and each
    // beat surges it forward (much more so on a "surge" phrase).
    const beatsPerLap = lerp(26, 9, d);
    const surge = (this.accent === "surge" ? 2.4 : 0.8) * (0.5 + d) * music.pulse;
    // Fast parts run the whole figure faster, steadily, on top of the tempo,
    // but never quicker than a lap every couple of seconds.
    const steady = Math.min((TAU * this.pace()) / (beatsPerLap * music.period) * (1 + 0.6 * music.fast), (TAU * this.pace()) / 2.2);
    const omega = steady * (1 + surge);
    this.clock += omega * dt * this.dir;
    this.rot += this.spin * (0.5 + d) * dt;
    return dropped;
  }

  /** Pass to engine.setGuide(). */
  readonly guide: Guide = (c, flock) => {
    if (this.weight < 0.01 || this.pattern === "drift") return null;
    const [px, py] = this.target(c);
    const [vx, vy] = this.velocity(c, px, py, flock.time);
    // Pursuit: move with the point, plus whatever closes the gap to it, and ask
    // for the speed that takes (faster to catch up, slower to wait for it), so
    // they hold their place on the figure instead of overshooting and circling.
    const dx = vx + (px - c.x) * 2.2;
    const dy = vy + (py - c.y) * 2.2;
    const pace = Math.max(0.3, Math.min(3.2, Math.hypot(dx, dy) / Math.max(1, flock.ownCruise(c))));
    // Far-away (small, slow) ones follow a little more loosely, which keeps some depth to it.
    return { angle: Math.atan2(dy, dx), weight: this.weight * (0.85 + 0.15 * c.depth), pace };
  };

  /** Beats per star jump: every other beat at the climax, once a bar before it. */
  private stepEvery() {
    return this.tier === "peak" ? 2 : 4;
  }

  private allPatterns() {
    const { calm, busy, peak } = this.repertoire;
    return [...calm, ...busy, ...peak];
  }

  /** A figure for the current tier that hasn't been seen in the last few changes. */
  private pick(drop = false): Pattern {
    const pool = this.repertoire[drop ? "peak" : this.tier];
    const fresh = pool.filter((p) => p !== this.pattern && !this.recent.includes(p));
    const options = fresh.length ? fresh : pool.filter((p) => p !== this.pattern);
    return pick(options.length ? options : pool);
  }

  private switchTo(pattern: Pattern) {
    if (this.pattern !== "drift") {
      this.recent.push(this.pattern);
      if (this.recent.length > 3) this.recent.shift();
    }
    this.pattern = pattern;
    this.beatsInPattern = 0;
    this.sinceSwitch = 0;
    this.v = this.vary(pattern, this.tier);
    this.accent = this.nextAccent();
    if (Math.random() < 0.5) this.dir = -this.dir;
    this.rot = UPRIGHT.has(pattern) ? 0 : Math.random() * TAU;
    this.spin = UPRIGHT.has(pattern) ? 0 : (Math.random() - 0.5) * 0.16;
  }

  /** Shuffled without repeats until all six have had a turn. */
  private nextAccent(): Accent {
    if (!this.accentBag.length) {
      this.accentBag = [...ACCENTS].sort(() => Math.random() - 0.5);
      if (this.accentBag[0] === this.accent) this.accentBag.push(this.accentBag.shift()!);
    }
    return this.accentBag.shift()!;
  }

  private vary(pattern: Pattern, tier: Tier): Variation {
    const [lx, ly] = pick([[1, 2], [1, 2], [2, 1], [2, 3], [3, 2]] as const);
    const points = pick([5, 6, 7]);
    return {
      lobes: pattern === "ripple" ? pick([3, 4, 5, 6]) : pick([3, 4, 5, 6, 7]),
      lx,
      ly,
      groups: pattern === "pinwheel" ? pick([3, 4, 5]) : pattern === "vee" ? pick([1, 2]) : pick([2, 3]),
      curl: (Math.random() < 0.5 ? -1 : 1) * lerp(0.5, 1.6, Math.random()),
      points,
      // Cut across: a pentagram, a star of David, a seven-pointed star.
      skip: points === 7 && tier === "peak" ? 3 : 2,
      squash: lerp(0.86, 1.08, Math.random()),
    };
  }

  /** Relative clock speed: longer paths go round more slowly so the animals can keep up. */
  private pace(): number {
    switch (this.pattern) {
      case "drift": return 0;
      case "ring": case "counter": return 1;
      case "ripple": return 0.9;
      case "eight": return 0.55 / Math.max(this.v.lx, this.v.ly / 2);
      case "flower": return 0.6;
      case "wings": return 0.7;
      case "spiral": return 0.8;
      case "vee": return 0.85;
      case "chase": return 0.85;
      case "star": return 0.5;
      case "pinwheel": return 0.55;
      case "box": return 0.8;
      case "bloom": return 0.4;
    }
  }

  /** The creature's point on the current figure, px. */
  private target(c: Creature): [number, number] {
    // Spread slots evenly round the figure, whatever the population.
    return this.point(c, frac(c.id * GOLDEN));
  }

  /**
   * How fast the creature's target is moving, px/s, measured frame to frame so
   * it includes everything (the figure turning, star jumps, flaps, beat kicks).
   */
  private velocity(c: Creature, x: number, y: number, t: number): [number, number] {
    const m = this.trail.get(c);
    if (!m || t - m.t > 0.5 || t < m.t) {
      this.trail.set(c, { x, y, t, vx: 0, vy: 0 });
      return [0, 0];
    }
    const dt = t - m.t;
    if (dt > 0) {
      let rx = (x - m.x) / dt;
      let ry = (y - m.y) / dt;
      // A jump (a new figure, a hard kick) shouldn't fling them across the widget.
      const sp = Math.hypot(rx, ry);
      if (sp > 450) {
        rx *= 450 / sp;
        ry *= 450 / sp;
      }
      const k = 1 - Math.exp(-dt * 12);
      m.vx += (rx - m.vx) * k;
      m.vy += (ry - m.vy) * k;
      m.x = x;
      m.y = y;
      m.t = t;
    }
    return [m.vx, m.vy];
  }

  /** A point on the current figure, in px. */
  private point(c: Creature, slot: number): [number, number] {
    const { cx, cy, rx, ry } = this.stage;
    const v = this.v;
    const clock = this.clock;
    const odd = c.id % 2 === 1;
    let u = 0;
    let w = 0;
    switch (this.pattern) {
      case "ring": {
        // A carousel.
        const th = slot * TAU + clock;
        u = Math.cos(th) * v.squash;
        w = Math.sin(th) / v.squash;
        break;
      }
      case "counter": {
        // Two rings turning opposite ways, threading past each other.
        const th = slot * TAU + (odd ? -clock : clock);
        const r = odd ? 0.78 : 1.04;
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "ripple": {
        // A ring with slow waves running round it.
        const th = slot * TAU + clock;
        const r = 0.94 + 0.12 * Math.sin(v.lobes * th - 1.1 * this.clock);
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "eight": {
        // A Lissajous loop crossing behind the album: a figure-eight, or a pretzel.
        const th = slot * TAU + clock;
        u = Math.sin(v.lx * th);
        w = Math.sin(v.ly * th) * 0.75;
        break;
      }
      case "flower": {
        // Petals that open out from behind the album.
        const th = slot * TAU + clock;
        const r = 0.72 + 0.32 * Math.cos(v.lobes * th + this.clock * 0.25);
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "wings": {
        // A butterfly: a big forewing and a smaller hindwing either side, the
        // two sides mirrored. Each wing is an oval the animals circle round, and
        // the wings beat with the music, forewings sweeping up as the hindwings
        // sweep down, wider towards the climax.
        const side = odd ? -1 : 1;
        const fore = frac(slot * 2) < 0.6;
        const flap = (0.18 + 0.2 * this.drive) * Math.sin(Math.PI * this.beatPos);
        const phi = fore ? -0.62 - flap : 0.8 + 0.6 * flap;
        const reach = fore ? 1.2 : 0.9;
        // Round the oval: long along the wing, narrower across it.
        const th = frac(slot * 7.3) * TAU + clock * 1.6;
        const along = reach * (0.66 + 0.36 * Math.cos(th));
        const across = reach * (fore ? 0.3 : 0.24) * v.squash * Math.sin(th);
        u = side * (along * Math.cos(phi) - across * Math.sin(phi));
        w = along * Math.sin(phi) + across * Math.cos(phi);
        break;
      }
      case "spiral": {
        // Streaming out from behind the album and round, like a galaxy. When a
        // slot reaches the edge it starts again at the middle, hidden by the art.
        const out = frac(slot + this.clock * 0.07 * this.dir);
        const th = slot * TAU * 3 + clock * 1.3 + out * 2.2;
        const r = 0.45 + 0.7 * out;
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "vee": {
        // V formations wheeling round the album, a leader out front and the
        // rest trailing in two lines, one inside the turn and one outside.
        const g = Math.floor(slot * v.groups);
        const back = frac(slot * v.groups) * 0.9;
        const th = clock + (g * TAU) / v.groups;
        const side = odd ? 1 : -1;
        const r = 0.9 + side * back * 0.55;
        // Trailing: back along the way it's turning, and out to its side.
        const lag = th - this.dir * back * 1.25;
        u = Math.cos(lag) * r;
        w = Math.sin(lag) * r;
        break;
      }
      case "chase": {
        // Two or three trains swooping in and out round the album, chasing each other.
        const g = Math.floor(slot * v.groups);
        const along = frac(slot * v.groups) * (TAU / v.groups) * 0.6;
        const th = clock + (g * TAU) / v.groups - along * this.dir;
        const r = 0.8 + 0.24 * Math.sin(v.lobes * th + this.clock * 0.3);
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "star": {
        // Small knots at the points of a star, darting to the next point on the beat.
        const n = v.points;
        const at = Math.floor(slot * n);
        const step = Math.floor(this.stepPos);
        const f = smooth(this.stepPos - step);
        const a0 = ((at + step * v.skip) * TAU) / n;
        const a1 = ((at + (step + 1) * v.skip) * TAU) / n;
        const knot = frac(slot * n) * TAU + clock * 2;
        u = lerp(Math.cos(a0), Math.cos(a1), f) * 0.98 + 0.13 * Math.cos(knot);
        w = lerp(Math.sin(a0), Math.sin(a1), f) * 0.98 + 0.13 * Math.sin(knot);
        break;
      }
      case "pinwheel": {
        // Curved spokes turning round the album.
        const arm = c.id % v.groups;
        const r = 0.38 + 0.78 * slot;
        const th = (arm * TAU) / v.groups + clock + v.curl * r;
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      case "box": {
        // Marching round a rounded square, crisp along the sides.
        const th = slot * TAU + clock;
        const cs = Math.cos(th);
        const sn = Math.sin(th);
        u = Math.sign(cs) * Math.abs(cs) ** 0.4 * 0.92;
        w = Math.sign(sn) * Math.abs(sn) ** 0.4 * 0.88;
        break;
      }
      case "bloom": {
        // Opening out and closing in once a bar, the two halves out of step,
        // so one ring blooms as the other folds in behind the album.
        const breath = 0.5 - 0.5 * Math.cos(TAU * (this.beatPos / 4 + (odd ? 0.5 : 0)));
        const th = slot * TAU + clock;
        const r = 0.45 + 0.62 * breath;
        u = r * Math.cos(th);
        w = r * Math.sin(th);
        break;
      }
      default:
        break;
    }

    // The beat accent for this phrase, scaled by how hard it hit and how close
    // the song is to its climax.
    const hit = this.pulse * (0.14 + 0.26 * this.drive);
    let scale = 1;
    let twist = 0;
    switch (this.accent) {
      case "breathe":
        scale += hit;
        break;
      case "contract":
        scale -= 0.8 * hit;
        break;
      case "alternate":
        scale += hit * ((c.id + this.beatCount) % 2 ? 1 : -0.8);
        break;
      case "wave":
        scale += 1.2 * hit * Math.cos(Math.atan2(w, u) * 3 - this.beatCount * 2.1);
        break;
      case "twist":
        twist = 1.6 * hit * (odd ? 1 : -1);
        break;
      case "surge":
        scale += 0.4 * hit;
        break;
    }
    const cos = Math.cos(this.rot + twist);
    const sin = Math.sin(this.rot + twist);
    const s = scale * this.breath;
    const x = (u * cos - w * sin) * s;
    const y = (u * sin + w * cos) * s;
    if (!this.stage.hug) return [cx + x * rx, cy + y * ry];
    // Round a rounded rectangle (a superellipse) instead of a circle, with the
    // figure squeezed towards it: what dips inside goes behind the album, and
    // what reaches out runs to the widget's edges.
    const r = Math.hypot(x, y);
    const a = Math.atan2(y, x);
    const ca = Math.abs(Math.cos(a));
    const sa = Math.abs(Math.sin(a));
    const rect = (ca ** 6 + sa ** 6) ** (-1 / 6);
    const k = rect * (1 + (r - 1) * 0.55);
    return [cx + Math.cos(a) * k * rx, cy + Math.sin(a) * k * ry];
  }
}

const tierRank = (t: Tier) => (t === "calm" ? 0 : t === "busy" ? 1 : 2);
