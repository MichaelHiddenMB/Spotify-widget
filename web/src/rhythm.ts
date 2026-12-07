/**
 * Turns loudness readings from Spotify's audio (about 30 a second) into
 * an energy level and beats for the animals to follow.
 *
 * If no real audio arrives while Spotify says it's playing (permission denied,
 * tap not started yet) it falls back to a gentle synthetic pulse so the
 * animals still feel alive.
 */
export interface Beat {
  beat: boolean;
  /** A noticeably heavier hit than usual. */
  strong: boolean;
  /** How hard it hit, 0..1: a light tap ~0.2, a heavy kick ~1. */
  strength: number;
}

const NO_BEAT: Beat = { beat: false, strong: false, strength: 0 };
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const SYNTH_BPM = 108;

export class Rhythm {
  /** 0..1, smoothed loudness relative to the song's recent peak. */
  energy = 0;
  /** Jumps by each beat's strength (up to 1), decaying quickly. */
  pulse = 0;
  /**
   * A smooth swell that rises with each hit in proportion to how hard it
   * lands, then relaxes, riding on top of the overall loudness: what the
   * animals' size and the shapes' breathing follow.
   */
  swell = 0;
  /** True while real audio is coming in. */
  live = false;
  /**
   * 0 calm → 1 climax, slow-moving: how loud this passage is against the
   * loudest part of the song lately, how busy the kicks are, and whether it's
   * building. Everything that should grow towards a climax follows this.
   */
  drive = 0;
  /** Loudness rising over the last several seconds (a build-up), 0..1. */
  build = 0;
  /** Estimated seconds per beat. */
  period = 60 / SYNTH_BPM;
  /**
   * 0..1, sustained: how fast the kicks are coming (about 0 at 120 BPM, 1 at
   * 190+). Rises within a second of a fast part starting and holds while it
   * lasts, so everything can run faster steadily rather than lurching per hit.
   */
  fast = 0;

  private target = 0;
  private peak = 0.05;
  private bassAvg = 0;
  private bassPeak = 0.02;
  private lastBeat = -1;
  private lastLoud = -1e9;
  private synthNext = 0;
  private synthCount = 0;
  private pending: Beat = NO_BEAT;
  // Long-range loudness, for build-ups and climaxes (peak above forgets in seconds).
  private lastFeed = 0;
  /** Level smoothed over ~2 s and ~10 s. */
  private mid = 0;
  private slow = 0;
  /**
   * Loudest `mid` lately, forgetting with a half-life of about 90 s. Kept
   * across songs: Spotify evens out loudness between tracks.
   */
  private ceiling = 0.02;
  private intensity = 0;
  /** Seconds of sound heard so far, for trusting the ceiling (the first song has nothing to compare with). */
  private heard = 0;
  /** Recent beats (time, strength), for how busy the drums are. */
  private hits: [number, number][] = [];
  /** Recent gaps between beats, for the tempo. */
  private gaps: number[] = [];

  /** A reading from Swift. level and bass are RMS, 0..1. */
  feed(level: number, bass: number, now: number) {
    if (level > 0.003) this.lastLoud = now;
    const dt = Math.min(0.2, Math.max(0, now - this.lastFeed));
    this.lastFeed = now;
    // Silence (paused, between songs) doesn't count, so resuming isn't a build-up.
    if (level > 0.003) {
      if (this.heard === 0) this.mid = this.slow = level;
      this.heard += dt;
      this.mid += (level - this.mid) * (1 - Math.exp(-dt / 2));
      this.slow += (level - this.slow) * (1 - Math.exp(-dt / 10));
      this.ceiling = Math.max(this.mid, this.ceiling * Math.exp(-dt * (Math.LN2 / 90)), 0.004);
      // Where this passage sits against the loudest lately: 9 dB down or more → 0, as loud → 1.
      // Until there's been enough to compare with, lean towards the middle.
      const raw = clamp01(1 + (20 * Math.log10(this.mid / this.ceiling)) / 9);
      const trust = clamp01(this.heard / 75);
      this.intensity = 0.5 + (raw - 0.5) * trust;
      this.build = clamp01(((this.mid - this.slow) / this.ceiling) * 3) * trust;
    }

    // Readings come in ~10 ms slices now; these rates were tuned at 30 per
    // second, so they're expressed per second to behave the same at any rate.
    const peakDecay = Math.exp(-dt * 0.12);
    this.peak = Math.max(level, this.peak * peakDecay, 0.02);
    this.target = Math.min(1, level / this.peak);

    this.bassPeak = Math.max(bass, this.bassPeak * peakDecay, 0.01);
    const rising = bass > this.bassAvg * 1.3 && bass > this.bassPeak * 0.3;
    if (rising && now - this.lastBeat > 0.28) {
      this.noteGap(now - this.lastBeat);
      this.lastBeat = now;
      // Strength: how far the hit jumps above the recent bass level, and how
      // loud it is against the loudest bass lately.
      const jump = clamp01((bass / Math.max(this.bassAvg, 1e-4) - 1.3) / 1.4);
      const loud = clamp01(bass / this.bassPeak);
      const strength = clamp01(0.75 * jump + 0.25 * loud * loud);
      this.pending = { beat: true, strong: bass > this.bassAvg * 1.75 || bass > this.bassPeak * 0.85, strength };
      this.hits.push([now, strength]);
    }
    this.bassAvg += (bass - this.bassAvg) * (1 - Math.exp(-dt * 1.86));
  }

  /** Once per animation frame. Returns any beat that happened since the last tick. */
  tick(dt: number, now: number, playing: boolean): Beat {
    this.live = playing && now - this.lastLoud < 2.5;
    let out = this.pending;
    this.pending = NO_BEAT;

    if (!playing) {
      this.target = 0;
      out = NO_BEAT;
    } else if (!this.live) {
      this.target = 0.4;
      this.period = 60 / SYNTH_BPM;
      if (now >= this.synthNext) {
        this.synthNext = now + 60 / SYNTH_BPM;
        const strong = this.synthCount++ % 4 === 0;
        out = { beat: true, strong, strength: strong ? 0.55 : 0.25 };
      }
    }

    const rate = this.target > this.energy ? 14 : 3;
    this.energy += (this.target - this.energy) * (1 - Math.exp(-dt * rate));
    this.pulse *= Math.exp(-dt * 5.5);
    if (out.beat) this.pulse = Math.max(this.pulse, 0.1 + 0.9 * out.strength);

    // Drive: loudness against the song's loudest, how busy the kicks are, and
    // any build-up. Rises over about a second, falls back over a few.
    while (this.hits.length && now - this.hits[0][0] > 4) this.hits.shift();
    let busy = 0;
    for (const [, s] of this.hits) busy += 0.4 + 0.6 * s;
    busy = clamp01(busy / 8);
    // Kicks per second over the last 3 s → fast.
    let recent = 0;
    for (const [t] of this.hits) if (now - t <= 3) recent++;
    const fastTarget = playing && this.live ? clamp01((recent / 3 - 2) / 1.2) : 0;
    const fastRate = fastTarget > this.fast ? 2.5 : 0.7;
    this.fast += (fastTarget - this.fast) * (1 - Math.exp(-dt * fastRate));

    let driveTarget = 0;
    if (playing) driveTarget = this.live ? clamp01(0.78 * this.intensity + 0.14 * busy + 0.25 * this.build - 0.1) : 0.4;
    const driveRate = driveTarget > this.drive ? 1.3 : 0.4;
    this.drive += (driveTarget - this.drive) * (1 - Math.exp(-dt * driveRate));

    // Swell eases up quickly (a few hundredths of a second) and relaxes slowly.
    // Hits land harder, and it sits higher, the closer the song is to its climax.
    const swellTarget = playing ? (0.45 + 0.55 * this.drive) * this.pulse + 0.3 * this.drive : 0;
    const swellRate = swellTarget > this.swell ? 22 : 4;
    this.swell += (swellTarget - this.swell) * (1 - Math.exp(-dt * swellRate));
    return out;
  }

  /** A new song: forget its predecessor's drums and tempo (loudness levels carry over). */
  newTrack() {
    this.hits = [];
    this.gaps = [];
    this.fast = 0;
    this.slow = this.mid;
    this.build = 0;
  }

  /** Tempo: the median gap between recent beats, folded into 80–180 BPM (fast parts stay fast). */
  private noteGap(gap: number) {
    if (gap < 0.28 || gap > 1.6) return;
    this.gaps.push(gap);
    if (this.gaps.length > 12) this.gaps.shift();
    if (this.gaps.length < 4) return;
    let p = [...this.gaps].sort((a, b) => a - b)[this.gaps.length >> 1];
    while (p > 0.75) p /= 2;
    while (p < 0.33) p *= 2;
    this.period += (p - this.period) * 0.3;
  }
}
