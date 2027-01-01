import type { Selection } from "./types";
import { round1 } from "./format";

export function audioChannels(buffer: AudioBuffer): Float32Array[] {
  return Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
}

// Use the existing display envelope; never cut into the selected phrase.
export function naturalCut(rms: Float32Array, duration: number, sel: Selection, protectStart: boolean): Selection {
  const rate = rms.length / duration;
  function power(a: number, b: number) {
    const lo = Math.max(0, Math.round(a * rate));
    const hi = Math.min(rms.length, Math.round(b * rate));
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += rms[i] * rms[i];
    return sum / Math.max(1, hi - lo);
  }
  function extend(edge: number, dir: -1 | 1, steps: number) {
    const current = power(edge - .04, edge + .04);
    const inside = dir < 0 ? power(edge, edge + .16) : power(edge - .16, edge);
    if (current < 1e-6 || current < inside * .4) return edge;
    // Both sides must be quiet for 40 ms. Stop at the first gap, not the deepest one.
    const threshold = Math.min(current, inside) * .3;
    for (let i = 1; i <= steps; i++) {
      const t = round1(edge + dir * i / 10);
      if (t < .04 || t > duration - .04) break;
      if (power(t - .04, t) <= threshold && power(t, t + .04) <= threshold) return t;
    }
    return edge;
  }
  return { start: protectStart ? sel.start : extend(sel.start, -1, 3), end: extend(sel.end, 1, 5) };
}

// Cached previews are 44.1 kHz stereo s16le. Carry partial 10 ms bins across IPC chunks.
export function previewRms(duration: number) {
  const samples = Math.round(duration * 44100) * 2;
  const stride = 441 * 2;
  const peaks = new Float32Array(Math.ceil(samples / stride));
  let index = 0, count = 0, sum = 0;
  const flush = () => {
    peaks[index++] = Math.sqrt(sum / count) / 32768;
    count = sum = 0;
  };
  return {
    push(pcm: Int16Array) {
      for (let i = 0; i < pcm.length; i++) {
        sum += pcm[i] * pcm[i];
        if (++count === stride) flush();
      }
    },
    finish() {
      if (index * stride + count !== samples) throw new Error("预览音轨不完整，请重新载入");
      if (count) flush();
      return peaks;
    },
  };
}

// One RMS value per ~1 ms, with finer bins for short clips at 32x zoom.
// Square before mixing so opposite-polarity stereo remains visible.
export function displayRms(channels: Float32Array[]): Float32Array {
  const length = channels[0].length;
  const stride = Math.min(22, Math.max(1, Math.floor(length / 65536)));
  const rms = new Float32Array(Math.ceil(length / stride));
  for (let i = 0, start = 0; start < length; i++, start += stride) {
    const end = Math.min(start + stride, length);
    let sum = 0;
    for (const ch of channels) {
      for (let j = start; j < end; j++) sum += ch[j] * ch[j];
    }
    rms[i] = Math.sqrt(sum / ((end - start) * channels.length));
  }
  return rms;
}
