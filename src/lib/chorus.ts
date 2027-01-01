/**
 * Lightweight chorus locator for ringtone selection.
 *
 * Pipeline: mono fixed 11025 Hz (box-weighted resample) -> STFT (2048/512, Hann) ->
 * per-block (~0.51 s) zero-mean chroma + 16-band log-texture + RMS -> for every
 * candidate window (1 s grid) look for sustained, far-away repeats (>= 45 s for
 * full songs) -> score = repeated-arrangement similarity + occurrence count +
 * loudness -> snap each start to the nearest strong repeat-section edge found by
 * diagonal runs of the self-similarity matrix -> non-max suppression.
 * Deterministic, dependency-free, no platform APIs.
 */

import { round1 } from "./format";

export interface ChorusCandidate {
  start: number;
  end: number;
  phraseEnd?: number;
  score: number;
}

export interface ChorusOptions {
  windowSec?: number;
  count?: number;
}

const TARGET_SR = 11025;
const FFT_SIZE = 2048;
const HOP = 512;
const MIN_DURATION_SEC = 12;
const BLOCK_TARGET_SEC = 0.5;
const CHROMA_DIM = 12;
const TEX_DIM = 16;
const TEX_MIN_HZ = 60;
const TEX_MAX_HZ = 5200;
const CHROMA_MIN_HZ = 65;
const CHROMA_MAX_HZ = 5000;
const LOUD_DB_SPAN = 24;
const MIN_ENERGY = 1e-10;
const MIN_BAND = 1e-6;
const ACTIVE_ENERGY_RATIO = 1e-4;
const CHROMA_WEIGHT = 0.65;
const TEX_WEIGHT = 0.35;
const CHROMA_GATE = 0.62;
const OCC_TOLERANCE = 0.06;
const OCC_SEPARATION_SEC = 8;
const MAX_OCCURRENCES = 3;
const OCC_BONUS = 0.18;
const LOUD_WEIGHT = 0.12;
const MAX_RAW_SCORE = 1 + LOUD_WEIGHT + OCC_BONUS;
const MIN_MATCH = 0.55;
const LAG_MIN_FULL_SEC = 45;
const LAG_MIN_SHORT_SEC = 8;
const MIN_START_GAP_SEC = 1.3;
const DEFAULT_WINDOW_SEC = 30;
const DEFAULT_COUNT = 3;
// Section-edge snapping (self-similarity diagonal runs).
const DIAG_SMOOTH_BLOCKS = 5;
const DIAG_THRESHOLD = 0.74;
const RUN_GAP_BLOCKS = 2;
const MIN_RUN_SEC = 14;
const MIN_RUN_RATIO = 0.45;
const MIN_RUN_FLOOR_SEC = 3;
const SNAP_RADIUS_SEC = 7;
const MAX_SIM_BLOCKS = 1800;
const WEAK_RATIO = 0.87;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

interface FftTables {
  rev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
}

let cachedTables: FftTables | null = null;

function getFftTables(): FftTables {
  if (cachedTables) return cachedTables;
  const n = FFT_SIZE;
  let bits = 0;
  while (1 << bits < n) bits++;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) {
    const ang = (2 * Math.PI * k) / n;
    cos[k] = Math.cos(ang);
    sin[k] = Math.sin(ang);
  }
  cachedTables = { rev, cos, sin };
  return cachedTables;
}

function fft(re: Float64Array, im: Float64Array, t: FftTables): void {
  const n = FFT_SIZE;
  for (let i = 0; i < n; i++) {
    const j = t.rev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const wr = t.cos[j * step];
        const wi = -t.sin[j * step];
        const a = i + j;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/**
 * Mix channels to mono and resample to a fixed 11025 Hz so results do not depend
 * on the device/source sample rate. Each output sample is the channel-averaged
 * source over one target-sample interval (box anti-alias + linear interpolation
 * of fractional edges). Non-finite samples are treated as silence.
 */
function resampleToMono(channels: Float32Array[], length: number, sampleRate: number): Float32Array {
  const ratio = sampleRate / TARGET_SR;
  const outLength = Math.floor(length / ratio);
  const out = new Float32Array(outLength);
  const chCount = channels.length;
  for (let i = 0; i < outLength; i++) {
    const center = (i + 0.5) * ratio;
    const lo = center - ratio * 0.5;
    const hi = center + ratio * 0.5;
    const j0 = Math.max(0, Math.floor(lo));
    const j1 = Math.min(length - 1, Math.floor(hi));
    let acc = 0;
    let wsum = 0;
    for (let j = j0; j <= j1; j++) {
      const a = Math.max(lo, j);
      const b = Math.min(hi, j + 1);
      const w = b - a;
      if (w <= 0) continue;
      let v = 0;
      for (let c = 0; c < chCount; c++) v += channels[c][j];
      acc += (v / chCount) * w;
      wsum += w;
    }
    let value = wsum > 0 ? acc / wsum : 0;
    if (!Number.isFinite(value)) {
      // Rare slow path: ignore NaN/Infinity samples inside the window.
      acc = 0;
      wsum = 0;
      for (let j = j0; j <= j1; j++) {
        const a = Math.max(lo, j);
        const b = Math.min(hi, j + 1);
        const w = b - a;
        if (w <= 0) continue;
        let v = 0;
        for (let c = 0; c < chCount; c++) {
          const s = channels[c][j];
          if (Number.isFinite(s)) v += s;
        }
        acc += (v / chCount) * w;
        wsum += w;
      }
      value = wsum > 0 && Number.isFinite(acc) ? acc / wsum : 0;
    }
    out[i] = value;
  }
  return out;
}

interface SongFeatures {
  bDur: number;
  numBlocks: number;
  chroma: Float32Array;
  tex: Float32Array;
  loud: Float32Array;
}

/** Zero-mean, per-block L2-normalized features, smoothed over neighbouring blocks. */
function standardize(raw: Float64Array, dim: number, numBlocks: number, logCompress: boolean, active: (b: number) => boolean): Float32Array {
  const a = Float64Array.from(raw);
  if (logCompress) {
    for (let i = 0; i < a.length; i++) a[i] = Math.log10(1 + Math.max(0, a[i]));
  }
  const out = new Float64Array(a.length);
  for (let d = 0; d < dim; d++) {
    let mean = 0;
    for (let b = 0; b < numBlocks; b++) mean += a[b * dim + d];
    mean /= numBlocks;
    let varSum = 0;
    for (let b = 0; b < numBlocks; b++) {
      const dv = a[b * dim + d] - mean;
      varSum += dv * dv;
    }
    const sd = Math.sqrt(varSum / numBlocks);
    if (sd > 1e-12) {
      for (let b = 0; b < numBlocks; b++) out[b * dim + d] = (a[b * dim + d] - mean) / sd;
    }
  }
  for (let b = 0; b < numBlocks; b++) {
    if (!active(b)) continue;
    let s = 0;
    for (let d = 0; d < dim; d++) s += out[b * dim + d] * out[b * dim + d];
    if (s > 1e-12) {
      const inv = 1 / Math.sqrt(s);
      for (let d = 0; d < dim; d++) out[b * dim + d] *= inv;
    }
  }
  const sm = new Float32Array(a.length);
  for (let b = 0; b < numBlocks; b++) {
    if (!active(b)) continue;
    const pb = b > 0 ? b - 1 : b;
    const nb = b + 1 < numBlocks ? b + 1 : b;
    let s = 0;
    for (let d = 0; d < dim; d++) {
      const v = 0.25 * out[pb * dim + d] + 0.5 * out[b * dim + d] + 0.25 * out[nb * dim + d];
      sm[b * dim + d] = v;
      s += v * v;
    }
    if (s > 1e-12) {
      const inv = 1 / Math.sqrt(s);
      for (let d = 0; d < dim; d++) sm[b * dim + d] *= inv;
    } else {
      for (let d = 0; d < dim; d++) sm[b * dim + d] = 0;
    }
  }
  return sm;
}

function extractFeatures(mono: Float32Array, spectrum?: Float64Array): SongFeatures | null {
  const n = mono.length;
  if (n < FFT_SIZE) return null;
  const framesPerBlock = Math.max(1, Math.round((TARGET_SR * BLOCK_TARGET_SEC) / HOP));
  const totalFrames = Math.floor(n / HOP);
  const numBlocks = Math.floor(totalFrames / framesPerBlock);
  if (numBlocks < 2) return null;
  const bDur = (framesPerBlock * HOP) / TARGET_SR;
  const stride = 2 + CHROMA_DIM + TEX_DIM;
  const rows = spectrum?.length === numBlocks * stride ? spectrum : null;
  const { chromaRaw, texRaw, blockEnergy, bandMag } = rawSpectrum(mono, numBlocks, framesPerBlock, rows);
  return normalizeSpectrum(chromaRaw, texRaw, blockEnergy, bandMag, bDur);
}

function rawSpectrum(mono: Float32Array, numBlocks: number, framesPerBlock: number, rows: Float64Array | null) {
  const n = mono.length;
  const usableFrames = numBlocks * framesPerBlock;
  const chromaRaw = new Float64Array(numBlocks * CHROMA_DIM);
  const texRaw = new Float64Array(numBlocks * TEX_DIM);
  const blockEnergy = new Float64Array(numBlocks);
  const bandMag = new Float64Array(numBlocks);
  if (rows) {
    for (let b = 0, i = 0; b < numBlocks; b++, i += 2 + CHROMA_DIM + TEX_DIM) {
      blockEnergy[b] = rows[i];
      bandMag[b] = rows[i+1];
      chromaRaw.set(rows.subarray(i+2, i+2+CHROMA_DIM), b*CHROMA_DIM);
      texRaw.set(rows.subarray(i+2+CHROMA_DIM, i+2+CHROMA_DIM+TEX_DIM), b*TEX_DIM);
    }
    return { chromaRaw, texRaw, blockEnergy, bandMag };
  }
  const tables = getFftTables();
  const win = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);

  const half = FFT_SIZE >> 1;
  const binPc = new Int8Array(half + 1).fill(-1);
  const binBand = new Int8Array(half + 1).fill(-1);
  for (let k = 1; k <= half; k++) {
    const f = (k * TARGET_SR) / FFT_SIZE;
    if (f >= CHROMA_MIN_HZ && f <= CHROMA_MAX_HZ) {
      const midi = 69 + 12 * Math.log2(f / 440);
      binPc[k] = ((Math.round(midi) % 12) + 12) % 12;
    }
    if (f >= TEX_MIN_HZ && f <= TEX_MAX_HZ) {
      const pos = (TEX_DIM * Math.log(f / TEX_MIN_HZ)) / Math.log(TEX_MAX_HZ / TEX_MIN_HZ);
      binBand[k] = clamp(Math.floor(pos), 0, TEX_DIM - 1);
    }
  }

  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);

  for (let f = 0; f < usableFrames; f++) {
    const start = f * HOP;
    const b = Math.floor(f / framesPerBlock);
    const endH = Math.min(start + HOP, n);
    let e = 0;
    for (let i = start; i < endH; i++) {
      const v = mono[i];
      e += v * v;
    }
    blockEnergy[b] += e / HOP;

    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = start + i;
      re[i] = idx < n ? mono[idx] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im, tables);

    const cb = b * CHROMA_DIM;
    const tb = b * TEX_DIM;
    let band = 0;
    for (let k = 1; k <= half; k++) {
      const pc = binPc[k];
      const bd = binBand[k];
      if (pc < 0 && bd < 0) continue;
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      if (pc >= 0) chromaRaw[cb + pc] += m;
      if (bd >= 0) {
        texRaw[tb + bd] += m;
        band += m;
      }
    }
    bandMag[b] += band;
  }

  for (let b = 0; b < numBlocks; b++) blockEnergy[b] /= framesPerBlock;
  return { chromaRaw, texRaw, blockEnergy, bandMag };
}

function normalizeSpectrum(chromaRaw: Float64Array, texRaw: Float64Array, blockEnergy: Float64Array, bandMag: Float64Array, bDur: number) {
  const numBlocks = blockEnergy.length;
  let maxEnergy = 0;
  let maxBand = 0;
  for (let b = 0; b < numBlocks; b++) {
    if (blockEnergy[b] > maxEnergy) maxEnergy = blockEnergy[b];
    if (bandMag[b] > maxBand) maxBand = bandMag[b];
  }
  // Silent, DC-only or sub-60 Hz rumble carries no usable tonal/spectral content.
  if (maxEnergy <= MIN_ENERGY || maxBand <= MIN_BAND) return null;

  const energyThreshold = maxEnergy * ACTIVE_ENERGY_RATIO;
  const active = (b: number) => blockEnergy[b] > energyThreshold;

  const db = new Float64Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) db[b] = 10 * Math.log10(blockEnergy[b] + 1e-12);
  const sorted = Float64Array.from(db).sort();
  const p95 = sorted[Math.min(numBlocks - 1, Math.floor(0.95 * (numBlocks - 1)))];
  const loud = new Float32Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) loud[b] = clamp((db[b] - (p95 - LOUD_DB_SPAN)) / LOUD_DB_SPAN, 0, 1);

  return {
    bDur,
    numBlocks,
    chroma: standardize(chromaRaw, CHROMA_DIM, numBlocks, false, active),
    tex: standardize(texRaw, TEX_DIM, numBlocks, true, active),
    loud,
  };
}

interface RepeatBoundary {
  block: number;
  weight: number;
}

/**
 * Locate repeat-section edges. Along every diagonal of the chroma+texture
 * self-similarity matrix (lags >= lagMinBlocks), a sustained run above
 * DIAG_THRESHOLD means two passages play the same material; the four run edges
 * are candidate section boundaries, weighted by run length x mean similarity.
 * Stream one diagonal at a time, keeping the original Float32 rounding.
 */
function findRepeatBoundaries(
  chroma: Float32Array,
  tex: Float32Array,
  n: number,
  lagMinBlocks: number,
  minRunBlocks: number,
): RepeatBoundary[] {
  if (n > MAX_SIM_BLOCKS) return [];
  const half = (DIAG_SMOOTH_BLOCKS - 1) >> 1;
  const prefix = new Float64Array(n + 1);
  const bounds: RepeatBoundary[] = [];
  for (let lag = lagMinBlocks; lag < n; lag++) {
    const m = n - lag;
    if (m < minRunBlocks) break;
    for (let i = 0; i < m; i++) {
      const c = dot(chroma, i, i + lag, CHROMA_DIM);
      const t = dot(tex, i, i + lag, TEX_DIM);
      prefix[i+1] = prefix[i] + Math.fround(CHROMA_WEIGHT * c + TEX_WEIGHT * t);
    }
    const smooth = (at: number): number => {
      const a = Math.max(0, at - half);
      const b = Math.min(m, at + half + 1);
      return (prefix[b] - prefix[a]) / (b - a);
    };
    let i = 0;
    while (i < m) {
      if (smooth(i) < DIAG_THRESHOLD) {
        i++;
        continue;
      }
      let j = i + 1;
      let gap = 0;
      while (j < m) {
        if (smooth(j) >= DIAG_THRESHOLD) gap = 0;
        else if (gap < RUN_GAP_BLOCKS) gap++;
        else break;
        j++;
      }
      const end = j - gap;
      const len = end - i;
      if (len >= minRunBlocks) {
        let sum = 0;
        for (let k = i; k < end; k++) sum += smooth(k);
        const weight = len * (sum / len);
        bounds.push(
          { block: i, weight },
          { block: end, weight },
          { block: i + lag, weight },
          { block: end + lag, weight },
        );
      }
      i = j;
    }
  }
  return bounds;
}

function dot(arr: Float32Array, s: number, p: number, dim: number) {
  const a = s * dim, b = p * dim;
  let d = 0;
  for (let k = 0; k < dim; k++) d += arr[a+k] * arr[b+k];
  return d;
}

// Each lag is symmetric. A single prefix gives every overlapping window in O(1).
function diagonal(arr: Float32Array, lag: number, prefix: Float64Array) {
  const end = prefix.length - 1 - lag;
  for (let i = 0; i < end; i++) prefix[i+1] = prefix[i] + dot(arr, i, i+lag, CHROMA_DIM);
}

function motifScores(chroma: Float32Array, n: number, w: number, gap: number) {
  const best = new Float64Array(n);
  const prefix = new Float64Array(n+1);
  for (let lag = gap; lag + w <= n; lag++) {
    diagonal(chroma, lag, prefix);
    for (let i = 0; i + w + lag <= n; i++) {
      const score = (prefix[i+w] - prefix[i]) / w;
      if (score > best[i]) best[i] = score;
      if (score > best[i+lag]) best[i+lag] = score;
    }
  }
  return best;
}

export interface ChorusGroup {
  label: string;
  items: ChorusCandidate[];
}

export function findChorusCandidates(channels: Float32Array[], sampleRate: number, options?: ChorusOptions): ChorusCandidate[] {
  return analyze(channels, sampleRate, options)[0]?.items ?? [];
}

export function findChorusGroups(channels: Float32Array[], sampleRate: number, lyrics = "", spectrum?: Float64Array): ChorusGroup[] {
  return analyze(channels, sampleRate, undefined, lyrics, spectrum);
}

function analyze(
  channels: Float32Array[], sampleRate: number, options?: ChorusOptions, lyrics?: string, spectrum?: Float64Array,
): ChorusGroup[] {
  if (!Array.isArray(channels) || channels.length === 0) return [];
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];

  let length = Infinity;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    if (!ch || typeof ch.length !== "number") return [];
    if (ch.length < length) length = ch.length;
  }
  if (!Number.isFinite(length) || length <= 0) return [];

  const duration = length / sampleRate;
  if (!(duration >= MIN_DURATION_SEC)) return [];

  const countOpt = options?.count;
  const count =
    typeof countOpt === "number" && Number.isFinite(countOpt)
      ? Math.max(0, Math.min(25, Math.floor(countOpt)))
      : DEFAULT_COUNT;
  if (count === 0) return [];

  let winSec = DEFAULT_WINDOW_SEC;
  const winOpt = options?.windowSec;
  if (typeof winOpt === "number" && Number.isFinite(winOpt) && winOpt > 0) winSec = winOpt;
  // Short tracks cannot host two full windows: shrink to fit ~two candidates.
  if (duration < 2 * winSec) winSec = Math.min(winSec, Math.max(8, duration * 0.45));

  const mono = channels.length === 1 && sampleRate === TARGET_SR && channels[0].every(Number.isFinite)
    ? channels[0] : resampleToMono(channels, length, sampleRate);
  const features = extractFeatures(mono, spectrum);
  if (!features) return [];

  const { bDur, numBlocks, chroma, loud } = features;
  const loudPrefix = new Float64Array(numBlocks + 1);
  for (let i = 0; i < numBlocks; i++) loudPrefix[i + 1] = loudPrefix[i] + loud[i];
  const original = rankRepeats(features, loudPrefix, duration, winSec, count);
  const groups: ChorusGroup[] = original.length ? [{ label: "综合推荐", items: original }] : [];
  if (lyrics === undefined || duration < 45 || numBlocks > MAX_SIM_BLOCKS) return groups;
  const used = original.map(c => c.start);
  function add(label: string, points: {start: number; score: number}[]) {
    const items: ChorusCandidate[] = [];
    for (const point of points.sort((a,b) => b.score-a.score || a.start-b.start)) {
      const start = round1(point.start);
      if (start < 0 || start + winSec > duration || used.some(s => Math.abs(s-start) < 6)) continue;
      if (items.some(c => Math.abs(c.start-start) < winSec+1)) continue;
      items.push({ start, end: round1(start+winSec), score: clamp(point.score, 0, 1) });
      used.push(start);
      if (items.length === count) break;
    }
    if (items.length) groups.push({label, items});
  }
  if (lyrics) {
    const { starts, accents } = lyricStarts(lyrics, duration, loud, bDur, original, mono);
    original.forEach((c, i) => { used[i] = c.start; });
    if (!original.length) {
      // Only a single matched pair gives us an unambiguous reference take.
      if (accents.length === 2) {
        const [first, repeat] = accents;
        const aligned = alignRepeat(mono, first.start, repeat.start);
        if (aligned + winSec <= duration) repeat.start = aligned;
      }
      add("乐句重音", accents);
    }
    add("歌词重复", starts);
  }

  // Score shorter motifs independently of the 30 s clip. Reuse the same FFT features.
  const phrase = Math.round(12 / bDur);
  const gap = Math.round(23 / bDur);
  const similarity = motifScores(chroma, numBlocks, phrase, gap);
  const motifs: {start:number; score:number}[] = [];
  const rises: typeof motifs = [];
  const avg = (a: number, b: number) => (loudPrefix[b] - loudPrefix[a]) / (b - a);
  const lead = Math.round(4 / bDur);
  for (let s = lead; s + phrase <= numBlocks && s*bDur+winSec <= duration; s++) {
    const sustained = avg(s, s+phrase);
    if (sustained < .32) continue;
    const rise = sustained - avg(s-lead,s);
    const start = s*bDur;
    if (rise > .075) rises.push({start, score: .7*sustained + .3*rise});
    const best = similarity[s];
    if (best >= .46) motifs.push({start, score: .72*best + .18*sustained + .1*rise});
  }
  add("短句重复", motifs);
  add("强弱变化", rises);
  return preferStrongEntry(groups, loud, bDur);
}

// Whole-second lyric tags can drift between takes. Compare 20 ms energy contours
// in two independent 3 s windows; keep the tag when the timing is ambiguous.
function alignRepeat(mono: Float32Array, first: number, repeat: number): number {
  if (repeat < 1 || (repeat + 7) * TARGET_SR > mono.length) return repeat;
  const envelope = (start: number, frames: number) => Float64Array.from({ length: frames }, (_, i) => {
    const end = Math.round((start + (i + 1) / 50) * TARGET_SR);
    let energy = 0;
    for (let j = Math.round((start + i / 50) * TARGET_SR); j < end; j++) energy += mono[j] ** 2;
    return Math.log(1e-8 + energy);
  });
  const ref = envelope(first, 300), other = envelope(repeat - 1, 400);
  function offset(from: number) {
    let best = 0, shift = 0, unshifted = 0;
    for (let k = 0; k <= 100; k++) {
      let x = 0, y = 0, xx = 0, yy = 0, xy = 0;
      for (let i = from; i < from + 150; i++) {
        const a = ref[i], b = other[i + k];
        x += a; y += b; xx += a*a; yy += b*b; xy += a*b;
      }
      const vx = xx - x*x/150, vy = yy - y*y/150;
      if (vx < 1 || vy < 1) continue;
      const score = (xy - x*y/150) / Math.sqrt(vx*vy);
      if (k === 50) unshifted = score;
      if (score > best) { best = score; shift = k - 50; }
    }
    return best >= .65 && best - unshifted >= .15 ? shift : 0;
  }
  const a = offset(0), b = offset(150);
  return a && b && Math.abs(a-b) <= 4 ? round1(repeat + (a+b)/100) : repeat;
}

// Compare both sides in the same 24 dB display-independent energy scale.
function entryLevel(loud: Float32Array, bDur: number, time: number) {
  const i = Math.round(time / bDur), span = Math.round(4 / bDur);
  if (i < span || i + span > loud.length) return { after: 0, rise: 0 };
  let before = 0, after = 0;
  for (let j = 0; j < span; j++) {
    before += loud[i - span + j];
    after += loud[i + j];
  }
  return { after: after / span, rise: (after - before) / span };
}

export function preferStrongEntry(groups: ChorusGroup[], loud: Float32Array, bDur: number): ChorusGroup[] {
  if (groups[0]?.label !== "综合推荐") return groups;
  const first = entryLevel(loud, bDur, groups[0].items[0].start);
  if (first.rise > -.4 || first.after > .45) return groups;
  const better = groups.find(g => {
    if (g.label !== "短句重复" && g.label !== "强弱变化") return false;
    const level = entryLevel(loud, bDur, g.items[0].start);
    return level.after >= .65 && level.rise >= 0;
  });
  return better ? [better, ...groups.filter(g => g !== better)] : groups;
}

// Refine only acoustic candidates supported by matching lyric runs, never manual edits.
export function refinePhrases(items: ChorusCandidate[], mono: Float32Array, times: number[], matches: (i:number,j:number) => boolean) {
  const power = (from: number, len: number) => {
    const a = Math.round(from * TARGET_SR), b = Math.round((from + len) * TARGET_SR);
    if (a < 0 || b > mono.length) return 0;
    let sum = 0;
    for (let k = a; k < b; k++) sum += mono[k] ** 2;
    return sum / (b - a);
  };
  const late = items.map(c => times.findIndex((t,i) => i + 2 < times.length && c.start - t >= .65 && c.start - t <= 1.1));
  const rise = (t: number) => power(t, .1) / (power(t - .08, .08) + 1e-7);
  for (const [i, c] of items.entries()) {
    const row = late[i];
    if (row < 0) continue;
    for (let j = i + 1; j < items.length; j++) {
      const other = late[j];
      if (other < 0 || ![0,1,2].every(k => matches(row+k, other+k))) continue;
      const d = items[j];
      // A common attack just before both cuts needs room for the default 0.2 s fade.
      let best = 6, shift = 0;
      for (let step = 4; step <= 9; step++) {
        const back = step / 20;
        const x = rise(c.start - back), y = rise(d.start - back);
        if (Math.min(x, y) < 1.35 || x*y <= best) continue;
        best = x*y;
        shift = Math.ceil((step + 3) / 2) / 10;
      }
      if (!shift) continue;
      for (const item of [c,d]) {
        item.start = round1(item.start - shift);
        item.end = round1(item.end - shift);
      }
      late[j] = -1;
      break;
    }
  }
  for (const c of items) {
    // A repeated closing line followed by a long break can finish beyond the 30 s window.
    const row = times.findIndex((t,i) => i >= 3 && t > c.end && t <= c.end + 7 && times[i+1] - t >= 6);
    if (row < 0) continue;
    const t = times[row];
    const repeated = times.some((s,i) => i >= 3 && Math.abs(s-t) > 20 && times[i+1]-s >= 6 &&
      [0,1,2,3].every(k => matches(Math.min(i,row)-k, Math.max(i,row)-k) && Math.abs(times[i-k]-times[row-k]-(s-t)) <= 1));
    if (!repeated) continue;
    let best = power(t, 3.5) * .2;
    for (let k = 15; k <= 30; k++) {
      const end = round1(t + k / 5);
      if (end > Math.min(c.end + 12, times[row+1] - .5, mono.length / TARGET_SR - .2)) break;
      const level = power(end - .2, .4);
      if (level < best) { best = level; c.phraseEnd = end; }
    }
  }
}

// Match runs, not isolated repeated words. Same-time translations form a single event.
function lyricStarts(lrc: string, duration: number, loud: Float32Array, bDur: number, items: ChorusCandidate[], mono: Float32Array) {
  const accents: {start:number; score:number}[] = [];
  const offset = Number(lrc.match(/\[offset:([+-]?\d+)\]/i)?.[1] ?? 0) / 1000;
  const events = new Map<number, Set<string>>();
  const stamps = /\[(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)\]/g;
  for (const line of lrc.split(/\r?\n/)) {
    const text = line.replace(stamps, "").replace(/<\d+:\d+(?:\.\d+)?>/g, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    if (text.length < 3 || text.length > 250) continue;
    for (const m of line.matchAll(stamps)) {
      const time = Number(m[1])*60 + Number(m[2]) - offset;
      if (time < 1 || time >= duration) continue;
      if (!events.has(time)) events.set(time, new Set());
      events.get(time)!.add(text);
      if (events.size > 1000) return { starts: [], accents: [] };
    }
  }
  const lines = [...events].sort(([a],[b])=>a-b);
  const matches = (a:number,b:number) => {
    for (const word of lines[a][1]) if (lines[b][1].has(word)) return true;
    return false;
  };
  refinePhrases(items, mono, lines.map(([time]) => time), matches);
  const points = new Map<number,number>();
  for (let i=0; i<lines.length-1; i++) for(let j=i+1; j<lines.length-1; j++) {
    const a=lines[i][0], b=lines[j][0];
    if (b-a < 20 || !matches(i,j)) continue;
    if (i>0 && a-lines[i-1][0]<=13 && b-lines[j-1][0]<=13 && matches(i-1,j-1)) continue;
    let n=1;
    while (n<10 && i+n<j && j+n<lines.length && matches(i+n,j+n)) {
      if (lines[i+n][0]-lines[i+n-1][0]>13 || Math.abs((lines[j+n][0]-lines[i+n][0])-(b-a))>3) break;
      n++;
    }
    if (n<2 || lines[i+n-1][0]-a<3) continue;
    for(const t of [a,b]) points.set(t,Math.max(points.get(t)??0,n/10));
    // A long repeat may include the lead-in. Look for a shared lift inside it,
    // not the loudest single sample or the last line of the run.
    if (n < 5 || lines[i+n-1][0] - a < 20) continue;
    let best = 0, at = 0;
    for (let k = 1; k < n-1; k++) {
      const x = entryLevel(loud, bDur, lines[i+k][0]);
      const y = entryLevel(loud, bDur, lines[j+k][0]);
      if (Math.min(x.rise, y.rise) <= 0 || x.rise + y.rise < .1) continue;
      const score = .4 * (x.after + y.after) + .1 * (x.rise + y.rise);
      if (score > best) { best = score; at = k; }
    }
    if (best >= .6) for (const row of [i,j]) accents.push({start:lines[row+at][0],score:best});
  }
  return { starts: Array.from(points,([start,score])=>({start,score})), accents };
}

function rankRepeats(features: SongFeatures, loudPrefix: Float64Array, duration: number, winSec: number, count: number): ChorusCandidate[] {
  const { bDur, numBlocks, chroma, tex } = features;
  const W = Math.min(numBlocks, Math.max(1, Math.round(winSec / bDur)));
  const maxStart = numBlocks - W;

  // Candidate starts on a 1 s time grid.
  const starts: number[] = [];
  for (let t = 0; ; t += 1) {
    const s = Math.min(maxStart, Math.round(t / bDur));
    if (starts.length === 0 || s !== starts[starts.length - 1]) starts.push(s);
    if (s >= maxStart) break;
  }
  const nStarts = starts.length;

  // Repeats closer than the window (or < 45 s in full songs) are usually the
  // same vamp/loop continuing, not a chorus coming back around.
  const lagMinSec = duration >= 120 ? LAG_MIN_FULL_SEC : Math.max(LAG_MIN_SHORT_SEC, Math.min(LAG_MIN_FULL_SEC, duration * 0.33));
  const lagMin = Math.max(W, Math.ceil(lagMinSec / bDur - 1e-9));
  const occSep = Math.max(1, Math.round(OCC_SEPARATION_SEC / bDur));
  const maxMatches = 2 * (numBlocks + 1);
  const sums = new Float64Array(maxMatches);
  const matchM = new Float32Array(maxMatches);
  const matchLag = new Int32Array(maxMatches);

  const rawScores: number[] = [];
  const gridScores = new Float32Array(nStarts);

  for (let i = 0; i < nStarts; i++) {
    const s = starts[i];
    let mCount = 0;
    // Keep lag order for occurrence counting; only update the edges of overlapping windows.
    const prev = i ? starts[i-1] : -1;
    for (let lag = lagMin; lag <= Math.max(s, maxStart-s); lag++) {
      for (let delta = lag; delta >= -lag; delta -= 2*lag) {
        const p = s + delta;
        if (p < 0 || p > maxStart) continue;
        const slot = numBlocks + delta;
        let sum = 0;
        if (prev >= 0 && prev + delta >= 0 && s - prev < W) {
          sum = sums[slot];
          for (let j = prev; j < s; j++) {
            sum -= dot(chroma, j, j+delta, CHROMA_DIM);
            sum += dot(chroma, j+W, j+W+delta, CHROMA_DIM);
          }
        } else {
          for (let j = 0; j < W; j++) sum += dot(chroma, s+j, p+j, CHROMA_DIM);
        }
        sums[slot] = sum;
        const c = sum / W;
        if (c < CHROMA_GATE) continue;
        let t = 0;
        for (let j = 0; j < W; j++) t += dot(tex, s+j, p+j, TEX_DIM);
        matchM[mCount] = CHROMA_WEIGHT * c + TEX_WEIGHT * (t/W);
        matchLag[mCount++] = delta;
      }
    }
    let bestM = -1; // No matches also falls below MIN_MATCH.
    for (let k = 0; k < mCount; k++) if (matchM[k] > bestM) bestM = matchM[k];
    if (bestM < MIN_MATCH) {
      rawScores.push(0);
      continue;
    }
    const acceptedLags: number[] = [];
    for (let k = 0; k < mCount && acceptedLags.length < MAX_OCCURRENCES; k++) {
      if (matchM[k] < bestM - OCC_TOLERANCE) continue;
      const lag = matchLag[k];
      let distinct = true;
      for (let j = 0; j < acceptedLags.length; j++) {
        if (Math.abs(acceptedLags[j] - lag) < occSep) {
          distinct = false;
          break;
        }
      }
      if (distinct) acceptedLags.push(lag);
    }
    const loudAvg = (loudPrefix[s + W] - loudPrefix[s]) / W;
    const occ = Math.max(1, acceptedLags.length);
    const raw = bestM + LOUD_WEIGHT * loudAvg + OCC_BONUS * ((occ - 1) / (MAX_OCCURRENCES - 1));
    rawScores.push(raw);
    gridScores[i] = clamp(raw / MAX_RAW_SCORE, 0, 1);
  }

  // Snap every grid start to the strongest repeat-section edge within reach, so
  // windows begin on the real phrase boundary instead of wherever the window
  // score happened to peak. Grid starts sharing an edge collapse into one
  // candidate during the non-max suppression below.
  const snappedStarts = Int32Array.from(starts);
  const minRunSec = Math.min(MIN_RUN_SEC, Math.max(MIN_RUN_FLOOR_SEC, winSec * MIN_RUN_RATIO));
  const minRunBlocks = Math.max(1, Math.ceil(minRunSec / bDur));
  const boundaries = findRepeatBoundaries(chroma, tex, numBlocks, lagMin, minRunBlocks);
  if (boundaries.length > 0) {
    const radius = Math.max(1, Math.ceil(SNAP_RADIUS_SEC / bDur));
    for (let i = 0; i < nStarts; i++) {
      const s = starts[i];
      let target = s;
      let bestWeight = -1;
      for (let b = 0; b < boundaries.length; b++) {
        const edge = boundaries[b];
        if (edge.block > maxStart || Math.abs(edge.block - s) > radius) continue;
        if (edge.weight > bestWeight) {
          bestWeight = edge.weight;
          target = edge.block;
        }
      }
      snappedStarts[i] = target;
    }
  }

  const order: number[] = [];
  for (let i = 0; i < nStarts; i++) if (rawScores[i] > 0) order.push(i);
  order.sort((a, b) => rawScores[b] - rawScores[a] || starts[a] - starts[b]);

  const gapBlocks = Math.max(1, Math.ceil(MIN_START_GAP_SEC / bDur));
  const picked: { block: number; score: number }[] = [];
  for (let k = 0; k < order.length && picked.length < count; k++) {
    const idx = order[k];
    const s = snappedStarts[idx];
    let ok = true;
    for (let j = 0; j < picked.length; j++) {
      const ps = picked[j].block;
      if (s < ps + W + gapBlocks && ps < s + W + gapBlocks) {
        ok = false;
        break;
      }
    }
    if (ok) picked.push({ block: s, score: gridScores[idx] });
  }
  if (picked.length === 0) return [];

  const maxEnd = Math.floor(duration * 10 + 1e-9) / 10;
  const results: ChorusCandidate[] = [];
  for (const p of picked) {
    const rawStart = clamp(p.block * bDur, 0, Math.max(0, duration - 0.2));
    const start = clamp(round1(rawStart), 0, Math.max(0, duration - 0.2));
    let end = clamp(round1(Math.min(duration, start + winSec)), 0, maxEnd);
    if (end <= start) end = maxEnd;
    if (!(end > start) || !Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(p.score)) continue;
    results.push({ start, end, score: clamp(p.score, 0, 1) });
  }
  results.sort((a, b) => b.score - a.score || a.start - b.start);
  // Weak trailing candidates are mostly bookend repeats (intro/outro) or
  // partial phrases; drop them rather than offering a misleading choice.
  if (results.length === 0) return results;
  const topScore = results[0].score;
  return results.filter((c, i) => i === 0 || c.score >= topScore * WEAK_RATIO);
}
