/**
 * The widget's interface: ascii-animals roaming the whole widget, the album
 * cover as coloured ASCII in the middle, and a text-mode player underneath.
 *
 * Swift drives it through window.widget (state, artwork, audio levels, animal)
 * and receives commands through webkit.messageHandlers.widget.
 */
import { ANIMAL_KEYS, AnimalEngine, type AnimalKey } from "../vendor/ascii-animals/src";
import { AsciiArt } from "./asciiArt";
import { Choreographer } from "./choreo";
import { accentFor, analyzeCover, backgroundFor, DEFAULT_ACCENT, DEFAULT_BG, hueDelta, hueOfRGB, trailFor, type RGB } from "./palette";
import { Rhythm } from "./rhythm";

interface PlayerState {
  running: boolean;
  playing: boolean;
  stopped: boolean;
  title: string;
  artist: string;
  album: string;
  trackID: string;
  position: number;
  duration: number;
  shuffle: boolean;
  repeating: boolean;
  volume: number;
  error: string | null;
}

const W = 360;
const H = 400;
const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';

// MARK: - Bridge helpers

const post = (msg: Record<string, unknown>) => {
  try {
    (window as any).webkit?.messageHandlers?.widget?.postMessage(msg);
  } catch {
    /* running in a plain browser */
  }
};
const log = (message: string) => post({ type: "log", message });
window.addEventListener("error", (e) => log(`${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => log(`unhandled rejection: ${String(e.reason)}`));

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// MARK: - Animals

/** Smaller creatures than the full-screen original, to suit a 360px widget. */
const WIDGET_TUNING = { size: 0.6 };
let animalKey: AnimalKey = "butterflies";
const engine = new AnimalEngine(el<HTMLCanvasElement>("animals"), {
  animal: animalKey,
  theme: "dark",
  tuning: WIDGET_TUNING,
});

/**
 * Each species' own way of getting more intense towards a climax, as
 * multipliers of its resting value: [knob, calm, climax]. Wings beat faster,
 * glides and rests get rarer, jellies pulse harder, crabs stop pausing…
 */
const INTENSITY: Record<AnimalKey, [string, number, number][]> = {
  butterflies: [["flapRate", 0.8, 1.9], ["glide", 1.3, 0.3]],
  koi: [["tailBeat", 0.8, 2.2], ["meander", 1.2, 0.3]],
  jellyfish: [["pulseRate", 0.8, 1.6], ["pulseGlow", 0.8, 1.9]],
  dragonflies: [["wingbeat", 0.8, 1.8], ["hover", 1.3, 0.35]],
  frogs: [["hop", 0.7, 1.8]],
  cranes: [["wingbeat", 0.75, 1.8], ["glide", 1.4, 0.3]],
  crabs: [["legSpeed", 0.8, 2.2], ["rest", 1.2, 0.15]],
};

/** The animal's own resting values, which the music modulates. */
let base = baseline();
let applied: Record<string, number> = {};

function baseline() {
  const t = engine.tuning;
  const own: Record<string, number> = {};
  for (const [key] of INTENSITY[animalKey]) own[key] = Number(t[key]);
  return { speed: Number(t.speed), shimmer: Number(t.shimmer), sparkle: Number(t.sparkle), trail: Number(t.trail), own };
}

function setAnimal(key: string) {
  if (!(ANIMAL_KEYS as string[]).includes(key) || key === animalKey) return;
  animalKey = key as AnimalKey;
  engine.setAnimal(animalKey, WIDGET_TUNING);
  choreo.setSpecies(animalKey);
  base = baseline();
  applied = {};
  updateColors(0, true); // recolour the new species to the cover straight away
}

function setKnob(key: string, value: number) {
  if (Math.abs((applied[key] ?? Number.NaN) - value) < 0.004) return;
  applied[key] = value;
  engine.set(key, value);
}

// MARK: - Album art

const artCanvas = el<HTMLCanvasElement>("art");
const art = new AsciiArt(artCanvas, 40, 22, 5, 9, `600 8px ${MONO}`);
const artBox = { x: Math.round((W - art.width) / 2), y: 18, w: art.width, h: art.height };
artCanvas.style.left = `${artBox.x}px`;
artCanvas.style.top = `${artBox.y}px`;

// MARK: - Colours from the cover

/**
 * The colour that should end up matching the cover, where it isn't the animal's
 * swatch: most koi on screen are red-and-white kohaku (the swatch is the gold
 * ogon), and on the white cranes it's the red crown that carries colour.
 */
const KEY_COLOUR: Partial<Record<AnimalKey, RGB>> = {
  koi: [222, 66, 40],
  cranes: [226, 36, 36],
};

/** The cover's dominant hue (null: no cover, or no real colour in it). */
let coverHue: number | null = null;
let targetBg: RGB = DEFAULT_BG;
let currentBg: [number, number, number] = [...DEFAULT_BG];
let targetAccent: RGB = DEFAULT_ACCENT;
/** Cover-coloured trail, or null for the animal's own. */
let coverTrail: RGB | null = null;
let currentTrail: [number, number, number] | null = null;
let currentAccent: [number, number, number] = [...DEFAULT_ACCENT];
let currentShift = 0;
let appliedColors = "";

/**
 * Ease the background and the animals' hue toward the cover's colours. The
 * hue shift turns each animal's signature colour (blue morphos, yellow koi…)
 * to the cover's hue, so the whole flock takes on the album's colour.
 */
function updateColors(dt: number, snap = false) {
  const k = snap ? 1 : 1 - Math.exp(-dt * 2.5);
  // Trails ease toward the cover colour, or back to the animal's own
  // (its dark-theme trail colour, which is what a zero hue shift draws).
  const trailTarget = coverTrail ?? (engine.animal.trail.dark as RGB);
  if (!currentTrail || snap) currentTrail = [...trailTarget];
  for (let i = 0; i < 3; i++) {
    currentBg[i] += (targetBg[i] - currentBg[i]) * k;
    currentAccent[i] += (targetAccent[i] - currentAccent[i]) * k;
    currentTrail[i] += (trailTarget[i] - currentTrail[i]) * k;
  }
  const targetShift = coverHue === null ? 0 : hueDelta(coverHue, hueOfRGB(KEY_COLOUR[animalKey] ?? engine.animal.swatch));
  currentShift = hueDelta(currentShift + hueDelta(targetShift, currentShift) * k, 0);

  const bg = currentBg.map(Math.round) as RGB;
  const accent = currentAccent.map(Math.round) as RGB;
  art.setAccent(accent); // cheap; only redraws the art when it changed
  const shift = Math.round(currentShift * 2) / 2;
  const trail = currentTrail.map(Math.round) as RGB;
  const key = `${bg}|${shift}|${trail}`;
  if (key === appliedColors) return;
  appliedColors = key;

  engine.setColors(bg, shift, trail);
  art.setBackground(`rgb(${bg})`);
  const root = document.documentElement.style;
  root.setProperty("--bg", `rgb(${bg})`);
  root.setProperty("--bg-rgb", bg.join(", "));
}

function setArtwork(dataURL: string | null) {
  if (!dataURL) {
    art.setImage(null);
    coverHue = null;
    targetBg = DEFAULT_BG;
    targetAccent = DEFAULT_ACCENT;
    coverTrail = null;
    return;
  }
  const img = new Image();
  img.onload = () => {
    art.setImage(img);
    const palette = analyzeCover(img);
    coverHue = palette.hue;
    targetBg = backgroundFor(palette);
    targetAccent = accentFor(palette);
    coverTrail = trailFor(palette);
  };
  img.onerror = () => log("artwork failed to decode");
  img.src = dataURL;
}

// MARK: - Player text

let state: PlayerState = {
  running: false,
  playing: false,
  stopped: true,
  title: "",
  artist: "",
  album: "",
  trackID: "",
  position: 0,
  duration: 0,
  shuffle: false,
  repeating: false,
  volume: 50,
  error: null,
};
let stateAt = performance.now();

const titleEl = el("title");
const artistEl = el("artist");
const progressEl = el("progress");
const posEl = el("t-pos");
const durEl = el("t-dur");
const progBar = el("prog-bar");
const controlsEl = el("controls");
const offlineEl = el("offline-controls");
const volumeEl = el("volume");
const volBar = el("vol-bar");
const volNum = el("vol-num");
const playBtn = el("b-play");
const shuffleBtn = el("b-shuffle");
const repeatBtn = el("b-repeat");

/** Width of one character in the panel font, and how many fit on a line. */
const charW = (() => {
  const probe = document.createElement("span");
  probe.className = "row";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.textContent = "M".repeat(40);
  el("panel").appendChild(probe);
  const w = probe.getBoundingClientRect().width / 40;
  probe.remove();
  return w || 6.6;
})();
const COLS = Math.floor((W - 32) / charW);

const fmt = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function currentPosition(now = performance.now()) {
  if (!state.playing) return state.position;
  return Math.min(state.duration, state.position + (now - stateAt) / 1000);
}

// Scrubbing: while dragging the bar shows the target position; after release the
// target is held briefly so a stale position from Spotify doesn't snap it back.
let seekDrag: number | null = null;
let seekHoldUntil = 0;

let lastProgress = "";
function renderProgress() {
  const pos = seekDrag ?? currentPosition();
  const right = fmt(state.duration);
  const left = fmt(pos).padStart(right.length, " ");
  const inner = Math.max(4, COLS - left.length - right.length - 4);
  const frac = state.duration > 0 ? clamp(pos / state.duration, 0, 1) : 0;
  const filled = Math.round(frac * inner);
  let bar = "=".repeat(filled);
  if (filled < inner) bar += state.duration > 0 ? ">" : ".";
  bar += ".".repeat(Math.max(0, inner - bar.length));
  const text = `${left}|${bar.slice(0, inner)}|${right}`;
  if (text === lastProgress) return;
  lastProgress = text;
  posEl.textContent = left;
  progBar.textContent = `[${bar.slice(0, inner)}]`;
  durEl.textContent = right;
}

// Volume shows the drag value while dragging, and holds it briefly after
// release until Spotify's reported value catches up.
let volumeDrag: number | null = null;
let volumeHeld = 0;
let volumeHoldUntil = 0;

function shownVolume() {
  if (volumeDrag !== null) return volumeDrag;
  if (performance.now() < volumeHoldUntil) return volumeHeld;
  return state.volume;
}

function renderVolume() {
  const v = Math.round(clamp(shownVolume(), 0, 100));
  const inner = Math.max(4, COLS - 4 - 4 - 2);
  const filled = Math.round((v / 100) * inner);
  volBar.textContent = `[${"#".repeat(filled)}${".".repeat(inner - filled)}]`;
  volNum.textContent = ` ${String(v).padStart(3, " ")}`;
}

function renderPanel() {
  const offline = !state.running;
  const idle = offline || state.stopped || !state.title;

  titleEl.textContent = offline ? "spotify isn't running" : idle ? "nothing playing" : state.title;
  artistEl.classList.toggle("error", !!state.error);
  artistEl.textContent = state.error ?? (offline ? "" : idle ? "press play" : state.artist);

  controlsEl.classList.toggle("hidden", offline);
  progressEl.classList.toggle("hidden", offline);
  volumeEl.classList.toggle("hidden", offline);
  offlineEl.classList.toggle("hidden", !offline);

  playBtn.classList.toggle("playing", state.playing);
  playBtn.title = state.playing ? "Pause" : "Play";
  shuffleBtn.classList.toggle("on", state.shuffle);
  shuffleBtn.title = state.shuffle ? "Disable shuffle" : "Enable shuffle";
  repeatBtn.classList.toggle("on", state.repeating);
  repeatBtn.title = state.repeating ? "Disable repeat" : "Enable repeat";

  lastProgress = "";
  renderProgress();
  renderVolume();
  reportHitRects();
}

/** Tell Swift where the controls are, so clicks elsewhere can drag the window. */
let lastHit = "";
function reportHitRects() {
  const rects: number[][] = [];
  document.querySelectorAll<HTMLElement>(".btn, #vol-bar, #prog-bar").forEach((node) => {
    if (node.closest(".hidden")) return;
    const r = node.getBoundingClientRect();
    if (r.width && r.height) rects.push([r.left - 2, r.top - 2, r.width + 4, r.height + 4]);
  });
  const json = JSON.stringify(rects);
  if (json === lastHit) return;
  lastHit = json;
  post({ type: "hit", rects });
}

// MARK: - Input

document.querySelectorAll<HTMLElement>(".btn[data-cmd]").forEach((btn) => {
  btn.addEventListener("pointerdown", () => btn.classList.add("pressed"));
  const release = () => btn.classList.remove("pressed");
  btn.addEventListener("pointerup", release);
  btn.addEventListener("pointerleave", release);
  btn.addEventListener("click", () => {
    const cmd = btn.dataset.cmd!;
    post({ type: "cmd", cmd });
    // A little flourish on skips so it feels connected.
    if (cmd === "next" || cmd === "previous") burst(0.7);
  });
});

function volumeFromX(clientX: number) {
  const r = volBar.getBoundingClientRect();
  return Math.round(clamp((clientX - r.left - charW) / (r.width - 2 * charW), 0, 1) * 100);
}

volBar.addEventListener("pointerdown", (e) => {
  volBar.setPointerCapture(e.pointerId);
  volumeDrag = volumeFromX(e.clientX);
  post({ type: "volume", value: volumeDrag, dragging: true });
  renderVolume();
});
volBar.addEventListener("pointermove", (e) => {
  if (volumeDrag === null) return;
  const v = volumeFromX(e.clientX);
  if (v === volumeDrag) return;
  volumeDrag = v;
  post({ type: "volume", value: v });
  renderVolume();
});
const endVolumeDrag = () => {
  if (volumeDrag === null) return;
  post({ type: "volume", value: volumeDrag, dragging: false });
  volumeHeld = volumeDrag;
  volumeHoldUntil = performance.now() + 1500;
  volumeDrag = null;
  renderVolume();
};
volBar.addEventListener("pointerup", endVolumeDrag);
volBar.addEventListener("pointercancel", endVolumeDrag);

function positionFromX(clientX: number) {
  const r = progBar.getBoundingClientRect();
  return clamp((clientX - r.left - charW) / (r.width - 2 * charW), 0, 1) * state.duration;
}

progBar.addEventListener("pointerdown", (e) => {
  if (!(state.duration > 0) || state.stopped) return;
  progBar.setPointerCapture(e.pointerId);
  progBar.classList.add("scrubbing");
  seekDrag = positionFromX(e.clientX);
  renderProgress();
});
progBar.addEventListener("pointermove", (e) => {
  if (seekDrag === null) return;
  seekDrag = positionFromX(e.clientX);
  renderProgress();
});
const endSeek = (commit: boolean) => {
  if (seekDrag === null) return;
  const target = seekDrag;
  seekDrag = null;
  progBar.classList.remove("scrubbing");
  if (commit) {
    post({ type: "seek", position: target });
    state = { ...state, position: target };
    stateAt = performance.now();
    seekHoldUntil = stateAt + 1500;
  }
  renderProgress();
};
progBar.addEventListener("pointerup", () => endSeek(true));
progBar.addEventListener("pointercancel", () => endSeek(false));

// MARK: - Music → animals

const rhythm = new Rhythm();
let lastScare = 0;

/**
 * Where the flock's figures go. Behind the album they run round a track down
 * the strips either side of it and along under it, so they're seen; with
 * animals allowed over the album, they circle it, a little low to use the
 * space underneath.
 */
const AROUND_ALBUM = { cx: W / 2, cy: 137, rx: 143, ry: 128, hug: true };
const OVER_ALBUM = { cx: W / 2, cy: 160, rx: 150, ry: 165 };
const choreo = new Choreographer(AROUND_ALBUM);
choreo.setSpecies(animalKey);
engine.setGuide(choreo.guide);

/** A random point on the album frame. */
function framePoint(): [number, number] {
  const { x, y, w, h } = artBox;
  const t = Math.random() * 2 * (w + h);
  return t < w ? [x + t, y] : t < w + h ? [x + w, y + t - w] : t < 2 * w + h ? [x + (t - w - h), y + h] : [x, y + (t - 2 * w - h)];
}

/** Scatter animals outward from a point on the album frame (with its glow). */
function frameScare(strong: boolean) {
  const [px, py] = framePoint();
  engine.scare(px, py, strong ? 170 : 110, strong ? 1 : 0.5);
}

/** Just the beat's glow off the album frame, sized by how hard it hit: nobody scatters. */
function frameGlow(strength: number) {
  const [px, py] = framePoint();
  engine.pulse(px, py, 5 + Math.round(3 * strength), 0.7 + 0.9 * strength);
}

/**
 * Audio slices from Swift, each due when it reaches your ears (the tap hears
 * Spotify ~170 ms before AirPods play it). Fed to the beat detector on time, so
 * the album flash and the animals land with the sound, not ahead of it.
 */
const audioQueue: { at: number; level: number; bass: number }[] = [];
function feedDueAudio(nowMs: number) {
  let n = 0;
  while (n < audioQueue.length && audioQueue[n].at <= nowMs) n++;
  if (!n) return;
  for (const c of audioQueue.splice(0, n)) {
    // Bass over the last ~33 ms (three slices), like the old 30-per-second readings.
    bassWindow.push(c.bass * c.bass);
    if (bassWindow.length > 3) bassWindow.shift();
    const bass = Math.sqrt(bassWindow.reduce((a, b) => a + b, 0) / bassWindow.length);
    rhythm.feed(c.level, bass, c.at / 1000);
  }
}
const bassWindow: number[] = [];

/** Everyone scatters from the album: track changes and skips. */
function burst(amount = 1) {
  engine.scare(artBox.x + artBox.w / 2, artBox.y + artBox.h / 2, 320, amount);
  rhythm.pulse = Math.max(rhythm.pulse, amount);
}

// MARK: - Animals over the album

/** When turned on, every animal flies in front of the album art. */
let overAlbum = false;
const frontCanvas = el<HTMLCanvasElement>("animals-front");
const allInFront = () => true;

function setOverAlbum(on: boolean) {
  overAlbum = !!on;
  engine.setFront(overAlbum ? frontCanvas : null, overAlbum ? allInFront : null);
  choreo.setStage(overAlbum ? OVER_ALBUM : AROUND_ALBUM);
}

let last = performance.now();
function frame(nowMs: number) {
  const now = nowMs / 1000;
  const dt = Math.min(0.1, (nowMs - last) / 1000);
  last = nowMs;

  const playing = state.running && state.playing;
  feedDueAudio(nowMs);
  const beat = rhythm.tick(dt, now, playing);
  const e = rhythm.energy;
  const p = rhythm.pulse;
  const d = rhythm.drive;
  const fast = rhythm.fast;
  const music = { playing, energy: e, pulse: p, swell: rhythm.swell, drive: d, period: rhythm.period, fast };
  if (choreo.update(dt, music, beat)) burst(0.6 + 0.4 * d); // a drop, or the climax arriving

  // Towards the climax: faster, bigger, more sparkly, and each hit kicks
  // harder. Paused: a slow drift.
  // A fast beat part lifts everyone's speed steadily for as long as it lasts.
  setKnob("speed", base.speed * (playing ? (0.5 + 1.5 * d + 0.3 * e + (0.4 + 0.6 * d) * p) * (1 + 0.6 * fast) : 0.2));
  // The animals themselves swell with each hit (see Rhythm.swell, which also
  // rises with the drive).
  setKnob("size", WIDGET_TUNING.size * (1 + 0.55 * rhythm.swell));
  setKnob("shimmer", base.shimmer + 0.2 * d + 0.5 * p);
  setKnob("sparkle", base.sparkle * (0.8 + 0.8 * d) + 0.25 * p);
  setKnob("trail", base.trail * (playing ? 0.5 + 0.5 * e + 0.6 * d : 0.4));
  // Each species' own motion: wingbeats, tail beats, leg speed, fewer rests.
  for (const [key, calm, peak] of INTENSITY[animalKey]) {
    if (!Number.isFinite(base.own[key])) continue;
    // Fast parts count towards it too: quicker wingbeats, tail beats and steps.
    const m = Math.min(1.3, d + 0.5 * fast);
    setKnob(key, base.own[key] * (playing ? Math.max(0.2, calm + (peak - calm) * m) : calm));
  }

  // Beats glow off the album frame. While drifting they also scatter the
  // animals; while they're drawing a shape, the shape's own surge is the
  // reaction, so the glow comes without the scatter.
  if (beat.beat && (beat.strong || (rhythm.live && now - lastScare > 0.5))) {
    lastScare = now;
    if (choreo.weight < 0.3) frameScare(beat.strong);
    else frameGlow(Math.max(beat.strength, beat.strong ? 0.6 : 0.3));
  }

  updateColors(dt);
  art.render(p, now, playing);
  if (playing || seekDrag !== null) renderProgress();
  if (volumeDrag === null && volumeHoldUntil && nowMs > volumeHoldUntil) {
    volumeHoldUntil = 0;
    renderVolume();
  }
  requestAnimationFrame(frame);
}

// MARK: - API for Swift

(window as any).widget = {
  update(next: PlayerState) {
    const previousTrack = state.trackID;
    // Just after a seek, ignore positions that still reflect the old spot.
    if (performance.now() < seekHoldUntil && next.trackID === state.trackID &&
        Math.abs(next.position - currentPosition()) > 1.5) {
      next = { ...next, position: currentPosition() };
    }
    state = next;
    stateAt = performance.now();
    if (previousTrack && next.trackID && next.trackID !== previousTrack) {
      rhythm.newTrack();
      burst(1);
    }
    renderPanel();
  },
  artwork: setArtwork,
  audio(level: number, bass: number) {
    rhythm.feed(level, bass, performance.now() / 1000);
  },
  /** [msUntilHeard, level, bass] slices, oldest first. */
  audioChunks(chunks: [number, number, number][]) {
    const now = performance.now();
    for (const [delay, level, bass] of chunks) {
      // Keep them in order even if the device latency changed between batches.
      const at = Math.max(now + delay, audioQueue.length ? audioQueue[audioQueue.length - 1].at : 0);
      audioQueue.push({ at, level, bass });
    }
    // A stall (e.g. the page was asleep): don't let a backlog build up.
    if (audioQueue.length > 400) audioQueue.splice(0, audioQueue.length - 400);
  },
  setAnimal,
  /** Whether the animals fly in front of the album art. */
  setOverAlbum,
  /**
   * A click on the background (Swift handles drags there). For every animal a
   * click only makes a pulse of glow: nobody flees, koi get no food.
   */
  tap(x: number, y: number) {
    engine.pulse(x, y);
  },
};

document.body.style.setProperty("--w", `${W}px`);
document.body.style.setProperty("--h", `${H}px`);
renderPanel();
requestAnimationFrame(frame);
window.addEventListener("load", reportHitRects);
post({ type: "ready" });
