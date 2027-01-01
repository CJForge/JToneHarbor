import type { Selection } from "./types";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** mm:ss.d (or mm:ss when decimals = 0) */
export function formatClock(sec: number, decimals: 0 | 1 = 1): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  if (decimals === 0) {
    const total = Math.round(safe);
    return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
  }
  const tenthsTotal = Math.round(safe * 10);
  const whole = Math.floor(tenthsTotal / 10);
  const tenths = tenthsTotal % 10;
  return `${pad2(Math.floor(whole / 60))}:${pad2(whole % 60)}.${tenths}`;
}

/** Accepts "mm:ss.d", "m:ss", "ss.d" and plain seconds; returns null when invalid. */
export function parseClock(text: string): number | null {
  const raw = text.trim().replace("：", ":").replace(",", ".");
  if (!raw) return null;
  const colon = raw.match(/^(\d+):([0-5]?\d)(?:\.(\d{1,2}))?$/);
  if (colon) {
    const min = Number(colon[1]);
    const s = Number(colon[2]);
    const frac = colon[3] ? Number(`0.${colon[3]}`) : 0;
    return min * 60 + s + frac;
  }
  const plain = raw.match(/^\d+(?:\.\d{1,2})?$/);
  if (!plain) return null;
  return Number(raw);
}

export const MIN_CLIP_SEC = 0.2;

export function clampSelection(start: number, end: number, duration: number, round = true): Selection {
  if (!Number.isFinite(duration) || duration <= 0) return { start: 0, end: 0 };
  let a = Number.isFinite(start) ? start : 0;
  let b = Number.isFinite(end) ? end : duration;
  a = Math.min(Math.max(a, 0), duration);
  b = Math.min(Math.max(b, 0), duration);
  if (b - a < MIN_CLIP_SEC) {
    const len = Math.min(MIN_CLIP_SEC, duration);
    b = Math.min(a + len, duration);
    a = Math.max(0, b - len);
  }
  return round ? { start: round1(a), end: round1(b) } : { start: a, end: b };
}

// Keep the opposite boundary identical, even if both ends of a short clip changed.
export function edgeRange(edge: keyof Selection, current: Selection, before = current, original = false): Selection {
  const version = original ? before : current;
  // A whole closing line can outlast the short A/B window. Play each actual ending.
  if (edge === "end" && current.end - before.end >= 1) {
    return { start: Math.max(before.start, version.end - 3), end: version.end };
  }
  return edge === "start"
    ? { start: version.start, end: Math.min(current.start + 3, before.end) }
    : { start: Math.max(before.start, current.end - 3), end: version.end };
}

// A mark beyond the opposite edge starts a new range instead of silently moving the playhead.
export function markSelection(sel: Selection, edge: keyof Selection, time: number, duration: number): Selection {
  const t = round1(time);
  return edge === "start"
    ? clampSelection(t, t >= sel.end ? duration : sel.end, duration)
    : clampSelection(t <= sel.start ? 0 : Math.min(sel.start, t - MIN_CLIP_SEC), t, duration);
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function seconds1(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  return safe.toFixed(1);
}

export function fileStem(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

export function codecLabel(info: { codec: string }): string {
  const c = info.codec.toLowerCase();
  if (c.startsWith("pcm_")) return "PCM";
  return c.toUpperCase();
}
