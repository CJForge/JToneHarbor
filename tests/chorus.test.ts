import { describe, expect, it, vi } from "vitest";
import { findChorusCandidates, findChorusGroups, preferStrongEntry, type ChorusCandidate } from "../src/lib/chorus";

const SR = 22050;
const SONG_SEC = 150;

// MIDI note sets for each chord voicing (all within 80-1100 Hz).
const C = [48, 52, 55, 60];
const Dm = [50, 53, 57, 62];
const Am = [45, 52, 57, 60];
const G = [43, 50, 55, 59];
const F = [41, 48, 53, 57];
const Em = [52, 55, 59, 64];
const D = [50, 54, 57, 62];
const Bm = [47, 50, 54, 59];
const Bb = [46, 53, 58, 62];
const E = [52, 56, 59, 64];

const CHORUS_CHORDS = [F, G, Am, C];
const CHORUS_MELODY = [[77], [79], [81], [84]];

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Render a chord/melody progression over [startSec, startSec + durSec). */
function addChords(
  buf: Float32Array,
  startSec: number,
  durSec: number,
  chordDurSec: number,
  chords: number[][],
  amp: number,
  melody?: number[][],
): void {
  const t0 = Math.round(startSec * SR);
  const total = Math.min(buf.length - t0, Math.round(durSec * SR));
  const step = Math.round(chordDurSec * SR);
  let idx = 0;
  for (let off = 0; off < total; off += step) {
    const len = Math.min(step, total - off);
    const notes = chords[idx % chords.length];
    const mel = melody ? melody[idx % melody.length] : [];
    const base = t0 + off;
    for (const midi of notes) {
      const w = (2 * Math.PI * midiToHz(midi)) / SR;
      for (let i = 0; i < len; i++) buf[base + i] += amp * Math.sin(w * i);
    }
    for (const midi of mel) {
      const w = (2 * Math.PI * midiToHz(midi)) / SR;
      for (let i = 0; i < len; i++) buf[base + i] += amp * 0.8 * Math.sin(w * i);
    }
    idx++;
  }
}

interface SongSpec {
  buf: Float32Array;
  choruses: Array<{ start: number; end: number }>;
}

/**
 * 150 s pop-like form:
 * intro 0-8 | verse1 8-24 (Dm Am F G) | chorus1 24-54 | verse2 54-70 (Em C D Bm) |
 * chorus2 70-100 | bridge 100-112 (Bb C Dm E) | chorus3 112-142 | outro 142-150.
 * Choruses are 30 s, loud, and share one arrangement; verses use other progressions.
 */
function buildSong(): SongSpec {
  const buf = new Float32Array(SR * SONG_SEC);
  addChords(buf, 0, 8, 8, [C], 0.03);
  addChords(buf, 8, 16, 2, [Dm, Am, F, G], 0.08);
  addChords(buf, 24, 30, 2.5, CHORUS_CHORDS, 0.2, CHORUS_MELODY);
  addChords(buf, 54, 16, 2, [Em, C, D, Bm], 0.08);
  addChords(buf, 70, 30, 2.5, CHORUS_CHORDS, 0.2, CHORUS_MELODY);
  addChords(buf, 100, 12, 2, [Bb, C, Dm, E], 0.12);
  addChords(buf, 112, 30, 2.5, CHORUS_CHORDS, 0.2, CHORUS_MELODY);
  addChords(buf, 142, 8, 8, [C], 0.03);
  return {
    buf,
    choruses: [
      { start: 24, end: 54 },
      { start: 70, end: 100 },
      { start: 112, end: 142 },
    ],
  };
}

function overlapSec(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function ratioInChoruses(c: ChorusCandidate, spec: SongSpec): number {
  let ov = 0;
  for (const ch of spec.choruses) ov += overlapSec(c.start, c.end, ch.start, ch.end);
  return ov / (c.end - c.start);
}

function expectRoundedToTenth(x: number): void {
  expect(Math.abs(x * 10 - Math.round(x * 10))).toBeLessThan(1e-6);
}

function expectWellFormed(res: ChorusCandidate[], duration: number): void {
  for (const c of res) {
    expect(Number.isFinite(c.start)).toBe(true);
    expect(Number.isFinite(c.end)).toBe(true);
    expect(Number.isFinite(c.score)).toBe(true);
    expect(c.score).toBeGreaterThanOrEqual(0);
    expect(c.score).toBeLessThanOrEqual(1);
    expect(c.start).toBeGreaterThanOrEqual(0);
    expect(c.end).toBeLessThanOrEqual(duration);
    expect(c.end).toBeGreaterThan(c.start);
    expectRoundedToTenth(c.start);
    expectRoundedToTenth(c.end);
  }
  for (let i = 1; i < res.length; i++) {
    expect(res[i - 1].score).toBeGreaterThanOrEqual(res[i].score);
  }
  const byStart = [...res].sort((a, b) => a.start - b.start);
  for (let i = 1; i < byStart.length; i++) {
    expect(byStart[i].start).toBeGreaterThanOrEqual(byStart[i - 1].end + 1 - 1e-9);
  }
}

const song = buildSong();

it("keeps time and stereo energy across split PCM blocks, including a partial last bin", async () => {
  const { previewRms } = await import("../src/lib/waveform");
  const pcm = new Int16Array(441 * 2 * 2 + 2);
  for (let i = 0; i < 441 * 2; i += 2) { pcm[i] = 16384; pcm[i + 1] = -16384; }
  pcm[pcm.length - 1] = -32768;
  const rms = previewRms(883 / 44100);
  rms.push(pcm.subarray(0, 333));
  rms.push(pcm.subarray(333));
  const peaks = rms.finish();
  expect(peaks.length).toBe(3);
  expect(peaks[0]).toBe(.5);
  expect(peaks[1]).toBe(0);
  expect(peaks[2]).toBeCloseTo(Math.SQRT1_2);
  expect(() => previewRms(1).finish()).toThrow();
});

it("releases failed workers and ignores stale errors after switching songs", async () => {
  const { analyzeChorus, resetChorus } = await import('../src/lib/chorusClient');
  const workers: TestWorker[] = [];
  class TestWorker {
    id = 0;
    terminate = vi.fn();
    onerror?: () => void;
    onmessage?: (ev: { data: { id: number; candidates: never[] } }) => void;
    constructor() { workers.push(this); }
    postMessage({ id }: { id: number }) {
      this.id = id;
      if (workers.length === 1) throw new Error('transfer failed');
    }
  }
  vi.stubGlobal('Worker', TestWorker);
  const run = () => analyzeChorus([new Float32Array(100)], 8000, '');
  try {
    await expect(run()).rejects.toThrow('transfer failed');
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    const cancelled = run();
    const oldError = workers[1].onerror;
    resetChorus();
    await expect(cancelled).rejects.toThrow('cancelled');
    const current = run();
    oldError?.();
    const currentWorker = workers[2];
    currentWorker.onmessage?.({ data: { id: currentWorker.id, candidates: [] } });
    await expect(current).resolves.toEqual([]);
    expect(currentWorker.terminate).toHaveBeenCalledOnce();
  } finally { resetChorus(); vi.unstubAllGlobals(); }
});

describe("alternative chorus groups", () => {
  it("keeps stereo energy, silence, and the partial last frame in compact display data", async () => {
    const { displayRms } = await import('../src/lib/waveform');
    const l = new Float32Array(22*65536+1), r = new Float32Array(l.length);
    l.fill(.5, 0, 22); r.fill(-.5, 0, 22); l[l.length-1] = 1;
    const peaks = displayRms([l,r]);
    expect(peaks.length).toBe(65537);
    expect(peaks[0]).toBe(.5);
    expect(peaks[1]).toBe(0);
    expect(peaks.at(-1)).toBeCloseTo(Math.SQRT1_2);
    expect(r[0]).toBe(-.5);
    expect(displayRms([new Float32Array(22050)]).length).toBe(22050);
  });
  it("matches the original 22.05 kHz path when mixing directly to the analysis rate", async () => {
    const { mixAnalysis } = await import('../src/lib/chorusClient');
    const left = new Float32Array([.25, .75, -.5, -.25, 1]);
    const right = new Float32Array([.75, .25, .5, .25, 1]);
    expect([...mixAnalysis([left, right], 22050).mono]).toEqual([.5, 0]);
    const {mono, sampleRate} = mixAnalysis([song.buf, song.buf], SR);
    expect(sampleRate).toBe(11025);
    expect(findChorusGroups([mono],sampleRate)).toEqual(findChorusGroups([song.buf],SR));
    expect(mixAnalysis([left],8000).sampleRate).toBe(8000);
  });
  it("keeps reference starts and scores at the original grid and does not allocate a square similarity table", () => {
    const Original = Float32Array;
    let largest = 0;
    const watch = new Proxy(Original, { construct(target, args) {
      if (typeof args[0] === 'number') largest = Math.max(largest, args[0]);
      return Reflect.construct(target, args);
    }});
    const input = new Original(song.buf.length/2);
    for (let i=0; i<input.length; i++) input[i] = (song.buf[2*i] + song.buf[2*i+1]) / 2;
    try {
      globalThis.Float32Array = watch;
      const result = findChorusGroups([input],11025);
      expect(result[0].items.map(c=>c.start)).toEqual([24,70,112.9]);
      expect(result[0].items[0].score).toBeCloseTo(.923133,5);
      expect(largest).toBeLessThan(293 * 293);
    } finally { globalThis.Float32Array = Original; }
  });
  it("keeps the original ranking and offers genuinely different starts without LRC", () => {
    const groups = findChorusGroups([song.buf], SR);
    expect(groups[0].items).toEqual(findChorusCandidates([song.buf], SR));
    expect(groups.length).toBeGreaterThan(1);
    const seen: number[] = [];
    for (const g of groups) {
      expectWellFormed(g.items, SONG_SEC);
      expect(g.items.length).toBeGreaterThan(0);
      for(const c of g.items) {
        expect(seen.every(s=>Math.abs(s-c.start)>=6)).toBe(true);
        seen.push(c.start);
      }
    }
  });
  it("finds different repeated lyric passages, respects offset and ignores isolated words", () => {
    const lrc = '[offset:500]\n[00:38.5][01:38.5]段落甲\n[00:43][01:43]段落乙\n[00:49][01:49]段落丙\n[00:02][01:02]hello';
    const g = findChorusGroups([song.buf], SR, lrc).find(v=>v.label==='歌词重复');
    expect(g?.items.map(c=>c.start)).toEqual([38,98]);
  });
  it("pads only matching late entries with a shared attack and keeps the 30 second window", async () => {
    const { refinePhrases } = await import('../src/lib/chorus');
    const x = new Float32Array(11025 * 100).fill(.04);
    const lines = [10, 12, 14, 60, 62, 64];
    const items = () => [10.9, 60.9].map(start => ({ start, end: start + 30, score: .9 }));
    const match = (i:number, j:number) => j - i === 3;
    x.fill(.4, Math.round(10.55 * 11025), 12 * 11025);
    const one = items(); refinePhrases(one, x, lines, match); expect(one).toEqual(items());
    x.fill(.4, Math.round(60.55 * 11025), 62 * 11025);
    const unrelated = items(); refinePhrases(unrelated, x, lines, () => false); expect(unrelated).toEqual(items());
    const both = items(); refinePhrases(both, x, lines, match);
    expect(both.map(c => [c.start,c.end])).toEqual([[10.4,40.4],[60.4,90.4]]);
  });
  it("offers a longer ending only for a repeated closing line followed by a real decay", async () => {
    const { refinePhrases } = await import('../src/lib/chorus');
    const x = new Float32Array(11025 * 130).fill(.2);
    const lines = [8,12,16,20,28,78,82,86,90,99];
    const match = (i:number,j:number) => j-i===5;
    const items = [{ start: 55, end: 85, score: .9 }];
    refinePhrases(items,x,lines,match); expect(items[0]).not.toHaveProperty('phraseEnd');
    x.fill(.01, 95 * 11025, Math.round(95.4 * 11025));
    refinePhrases(items,x,lines,match);
    expect(items[0]).toMatchObject({start:55,end:85,phraseEnd:95.2});
  });
  it("does not present the tail of a repeated lyric run as a new phrase", () => {
    const lrc = Array.from({length:9},(_,i)=>`[00:${10+i*5}][01:${10+i*5}]test line ${i}`).join('\n');
    const group = findChorusGroups([song.buf],SR,lrc).find(g=>g.label==='歌词重复');
    expect(group?.items.map(c=>c.start)).toEqual([10]);
  });
  it("finds the same internal lift in two long lyric runs without discarding the run starts", () => {
    const buf = new Float32Array(SR*150);
    const stamp = (s:number) => `[0${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}]`;
    const lines = Array.from({length:8},(_,i)=>stamp(8+5*i)+stamp(72+5*i)+`phrase ${i}`).join('\n');
    for (const s of [8,72]) {
      // Different arrangements: the full 30 s audio matcher must miss the repeat.
      addChords(buf,s,40,5,s===8 ? [Dm,Em,C,G,F,D,Bm,Am] : [G,F,D,Bm,Em,C,Am,Bb],.04);
      addChords(buf,s+20,5,5,s===8 ? [F] : [Em],.3);
    }
    const groups = findChorusGroups([buf], SR, lines);
    expect(groups.find(g=>g.label==='乐句重音')?.items.map(c=>c.start)).toEqual([28,92]);
    expect(groups.flatMap(g=>g.items).some(c=>Math.abs(c.start-8)<2)).toBe(true);
  });
  it("aligns only a consistently late second sung entry, not its first occurrence or an ambiguous repeat", () => {
    const stamp = (s:number) => `[0${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}]`;
    const lines = Array.from({length:8},(_,i)=>stamp(8+5*i)+stamp(72+5*i)+`phrase ${i}`).join('\n');
    for (const split of [false, true]) {
      const buf = new Float32Array(SR*150);
      for (const s of [8,72]) {
        addChords(buf,s,40,5,s===8 ? [Dm,Em,C,G,F,D,Bm,Am] : [G,F,D,Bm,Em,C,Am,Bb],.04);
        for (let i = 0; i < 60; i++) {
          const delay = s === 8 ? 0 : split && i >= 30 ? .1 : .6;
          addChords(buf,s+20+delay+i/10,.1,.1,s===8 ? [F] : [Em],.15+.22*Math.sin(i*i+1)**2);
        }
      }
      const group = findChorusGroups([buf],SR,lines).find(g=>g.label==='乐句重音');
      expect(group?.items.map(c=>[c.start,c.end])).toEqual([[28,58],split ? [92,122] : [92.6,122.6]]);
    }
  });
  it("demotes a drop into a quiet tail but preserves every group", () => {
    const groups = ["综合推荐", "歌词重复", "短句重复", "强弱变化"].map((label,i)=>({label,items:[{start:10+i*35,end:40+i*35,score:.9}]}));
    const loud = new Float32Array(150).fill(.9);
    loud.fill(.15,10,20);
    expect(preferStrongEntry(groups,loud,1).map(g=>g.label)).toEqual(["短句重复","综合推荐","歌词重复","强弱变化"]);
    loud.fill(.85,10,20);
    expect(preferStrongEntry(groups,loud,1)).toEqual(groups);
    expect(groups[0].label).toBe("综合推荐");
  });
  it("never invents groups for silence, even with a matching sidecar", () => {
    expect(findChorusGroups([new Float32Array(SR * 90)],SR,'[00:10][00:50]first\n[00:13][00:53]next')).toEqual([]);
  });
});

describe("findChorusCandidates", () => {
  it("finds the repeated loud choruses of a 150 s synthetic song", () => {
    const t0 = performance.now();
    const res = findChorusCandidates([song.buf], SR);
    const elapsedMs = performance.now() - t0;
    console.log("synthetic 150 s:", JSON.stringify(res), `${elapsedMs.toFixed(1)} ms`);

    expect(res.length).toBeLessThanOrEqual(3);
    expect(res.length).toBeGreaterThanOrEqual(2);
    expectWellFormed(res, SONG_SEC);

    // Every returned candidate is ringtone-window length.
    for (const c of res) expect(Math.abs(c.end - c.start - 30)).toBeLessThanOrEqual(0.2);

    // Top candidate sits on a true chorus for at least half its length,
    // and at least two returned candidates do the same.
    const ratios = res.map((c) => ratioInChoruses(c, song));
    expect(ratios[0]).toBeGreaterThanOrEqual(0.5);
    expect(ratios.filter((r) => r >= 0.5).length).toBeGreaterThanOrEqual(2);

    // Each true chorus should be discovered by some candidate.
    for (const ch of song.choruses) {
      const found = res.some((c) => overlapSec(c.start, c.end, ch.start, ch.end) >= 20);
      expect(found).toBe(true);
    }

    // Section-edge snapping: every candidate starts within 2 s of a true chorus start.
    for (const c of res) {
      const nearest = Math.min(...song.choruses.map((ch) => Math.abs(c.start - ch.start)));
      expect(nearest).toBeLessThanOrEqual(2);
    }
  });

  it("is deterministic and does not mutate its input", () => {
    const copy = song.buf.slice();
    const a = findChorusCandidates([song.buf], SR);
    const b = findChorusCandidates([song.buf], SR);
    expect(b).toEqual(a);
    expect(song.buf).toEqual(copy);
    // Options object is not mutated either.
    const opts = { windowSec: 20, count: 2 };
    const c = findChorusCandidates([song.buf], SR, opts);
    expect(opts).toEqual({ windowSec: 20, count: 2 });
    expect(c.length).toBeLessThanOrEqual(2);
    for (const cand of c) expect(Math.abs(cand.end - cand.start - 20)).toBeLessThanOrEqual(0.2);
  });

  it("handles stereo input like mono when channels are duplicated", () => {
    const stereo = song.buf.slice();
    const res = findChorusCandidates([song.buf, stereo], SR);
    expect(res).toEqual(findChorusCandidates([song.buf], SR));
    expect(res.length).toBeGreaterThanOrEqual(2);
    expectWellFormed(res, SONG_SEC);

    // Different (uncorrelated-ish) stereo channels still work: right channel is
    // a quieter, detuned copy.
    const right = new Float32Array(song.buf.length);
    for (let i = 0; i < right.length; i++) right[i] = song.buf[i] * 0.5;
    const res2 = findChorusCandidates([song.buf, right], SR);
    expect(res2.length).toBeGreaterThanOrEqual(2);
    expect(ratioInChoruses(res2[0], song)).toBeGreaterThanOrEqual(0.5);
    expectWellFormed(res2, SONG_SEC);
  });

  it("returns [] for silent, constant, too-short or invalid input without NaN", () => {
    expect(findChorusCandidates([], SR)).toEqual([]);
    expect(findChorusCandidates([new Float32Array(0)], SR)).toEqual([]);
    expect(findChorusCandidates([new Float32Array(SR * 30)], SR)).toEqual([]);
    expect(
      findChorusCandidates([new Float32Array(SR * 30), new Float32Array(SR * 30)], SR),
    ).toEqual([]);
    // Constant DC input carries no tonal/spectral content.
    const dc = new Float32Array(SR * 30).fill(0.5);
    expect(findChorusCandidates([dc], SR)).toEqual([]);
    // Sub-12 s input is rejected even if it is loud and tonal.
    const short = new Float32Array(SR * 11);
    addChords(short, 0, 11, 1.1, CHORUS_CHORDS, 0.3);
    expect(findChorusCandidates([short], SR)).toEqual([]);
    // Invalid sample rates / zero channels.
    expect(findChorusCandidates([song.buf], 0)).toEqual([]);
    expect(findChorusCandidates([song.buf], -44100)).toEqual([]);
    expect(findChorusCandidates([song.buf], NaN)).toEqual([]);
    expect(findChorusCandidates([], 44100)).toEqual([]);
    // Channels of mismatched length use the shortest one (2 s -> too short).
    expect(
      findChorusCandidates([song.buf, new Float32Array(SR * 2)], SR),
    ).toEqual([]);
    // count: 0 yields nothing.
    expect(findChorusCandidates([song.buf], SR, { count: 0 })).toEqual([]);
  });

  it("keeps candidate durations at the chosen window, including shrunk windows on short tracks", () => {
    const res = findChorusCandidates([song.buf], SR);
    expect(res.length).toBeGreaterThan(0);
    for (const c of res) expect(Math.abs(c.end - c.start - 30)).toBeLessThanOrEqual(0.2);

    // 20 s track: 20 < 2 * 30, so window = clamp(20 * 0.45, 8, 30) = 9 s.
    const shortSong = new Float32Array(SR * 20);
    addChords(shortSong, 0, 8, 2, CHORUS_CHORDS, 0.3, CHORUS_MELODY);
    addChords(shortSong, 8, 2, 2, [Dm], 0.08);
    addChords(shortSong, 10, 8, 2, CHORUS_CHORDS, 0.3, CHORUS_MELODY);
    addChords(shortSong, 18, 2, 2, [C], 0.03);
    const resShort = findChorusCandidates([shortSong], SR);
    expect(resShort.length).toBeGreaterThanOrEqual(1);
    expectWellFormed(resShort, 20);
    for (const c of resShort) expect(Math.abs(c.end - c.start - 9)).toBeLessThanOrEqual(0.2);
  });
});
