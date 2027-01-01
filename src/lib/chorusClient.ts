import type { ChorusGroup } from "./chorus";
import { invoke } from "@tauri-apps/api/core";

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (c: ChorusGroup[]) => void; reject: (e: Error) => void }>();

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL("./chorus.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (ev: MessageEvent<{ id: number; candidates?: ChorusGroup[]; failed?: boolean }>) => {
    const job = pending.get(ev.data.id);
    if (!job) return;
    pending.delete(ev.data.id);
    if (!pending.size && worker === w) resetChorus();
    if (ev.data.failed) job.reject(new Error("chorus analysis failed"));
    else job.resolve(ev.data.candidates ?? []);
  };
  w.onerror = w.onmessageerror = () => {
    if (worker === w) resetChorus("chorus worker error");
  };
  worker = w;
  return w;
}

/** Drop the current worker and any in-flight analysis (e.g. when switching files). */
export function resetChorus(reason = "chorus analysis cancelled"): void {
  seq++;
  worker?.terminate();
  worker = null;
  for (const job of pending.values()) job.reject(new Error(reason));
  pending.clear();
}

export function mixAnalysis(channels: Float32Array[], sampleRate: number) {
  const len = Math.min(...channels.map(c => c.length));
  if (sampleRate === 22050 && channels.length === 2) {
    const [l, r] = channels;
    const mono = new Float32Array(Math.floor(len / 2));
    // Match the old Float32 channel sum before averaging adjacent samples.
    for (let i = 0, j = 0; i < mono.length; i++, j += 2) {
      const a = Math.fround(l[j] + r[j]), b = Math.fround(l[j+1] + r[j+1]);
      mono[i] = ((Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0)) * .25;
    }
    return { mono, sampleRate: 11025 };
  }
  const mono = new Float32Array(len);
  for (const ch of channels) {
    for (let i = 0; i < len; i++) mono[i] += ch[i];
  }
  const scale = 1 / channels.length;
  for (let i = 0; i < len; i++) mono[i] *= scale;

  return { mono, sampleRate };
}

export async function analyzeChorus(channels: Float32Array[], rate: number, lyrics: string): Promise<ChorusGroup[]> {
  if (!channels.length || !channels.every(c => c.length) || !(rate > 0)) return [];
  const { mono, sampleRate } = mixAnalysis(channels, rate);
  const id = ++seq;
  let spectrum: Float64Array | undefined;
  if (sampleRate === 11025 && mono.length <= sampleRate * 960) {
    try {
      const data = await invoke<ArrayBuffer>('chorus_spectrum', new Uint8Array(mono.buffer));
      spectrum = new Float64Array(data);
    } catch { /* Worker computes the same features if the native call fails. */ }
    if (id !== seq) return [];
  }
  return new Promise<ChorusGroup[]>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      const transfer = spectrum ? [mono.buffer, spectrum.buffer] : [mono.buffer];
      ensureWorker().postMessage({ id, sampleRate, mono, lyrics, spectrum }, transfer);
    } catch (err) {
      pending.delete(id);
      if (!pending.size) resetChorus();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
