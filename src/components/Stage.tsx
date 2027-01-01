import { useCallback, useEffect, useRef, useState } from "react";
import WaveSurfer from "wavesurfer.js";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import RegionsPlugin, { type Region } from "wavesurfer.js/plugins/regions";
import TimelinePlugin from "wavesurfer.js/plugins/timeline";
import type { ChorusCandidate, ChorusGroup } from "../lib/chorus";
import type { EditSelection, Selection } from "../lib/types";
import { isFullTrack, type OutputRange } from "../lib/presets";
import { edgeRange, formatClock, markSelection, MIN_CLIP_SEC, round1, seconds1 } from "../lib/format";
import { SelectionBar } from "./SelectionBar";
import { audioChannels, displayRms, naturalCut } from "../lib/waveform";
import { CheckIcon, LoopIcon, MinusIcon, PauseIcon, PlayIcon, PlusIcon, RefreshIcon } from "./Icons";

export type ChorusState = "idle" | "analyzing" | "done" | "none" | "failed";

type RegionsInstance = ReturnType<typeof RegionsPlugin.create>;

const MAX_ZOOM = 32;
const REGION_OPTIONS = {
  color: "rgba(224, 68, 43, 0.09)", drag: true, resize: true,
  resizeStart: true, resizeEnd: true, minLength: MIN_CLIP_SEC,
};

type WavePeaks = Array<Float32Array | number[]>;

interface LoudnessStats {
  ceilDb: number;
  floorDb: number;
}

const FALLBACK_LOUDNESS: LoudnessStats = { ceilDb: -8, floorDb: -30 };
const BAR_PITCH_CSS = 2;
const BAR_WIDTH_CSS = 1.4;

// Use the same display scale across all zoom tiles; never normalise individual phrases.
function computeLoudnessStats(buffer: AudioBuffer): LoudnessStats | null {
  const channels = audioChannels(buffer);
  const length = buffer.length;
  if (channels.length === 0 || length <= 0) return null;
  const frame = Math.max(1, Math.round(buffer.sampleRate * 0.25));
  const frameDbs: number[] = [];
  for (let start = 0; start < length; start += frame) {
    const end = Math.min(length, start + frame);
    let sum = 0;
    for (const ch of channels) {
      for (let i = start; i < end; i++) {
        const v = ch[i];
        sum += v * v;
      }
    }
    const power = sum / ((end - start) * channels.length);
    if (power > 0 && Number.isFinite(power)) frameDbs.push(10 * Math.log10(power));
  }
  if (frameDbs.length === 0) return null;
  frameDbs.sort((a, b) => a - b);
  const percentile = (q: number) => frameDbs[Math.floor(frameDbs.length * q)];
  const top = percentile(.95);
  // Expand compressed masters without turning tiny differences or background noise into peaks.
  const span = Math.min(22, Math.max(6, (top - percentile(.2)) * 1.4));
  return { ceilDb: top + 1.1, floorDb: top + 1.1 - span };
}

// Decode once at the existing analysis rate. Playback still uses the original WAV.
// Fall back to WaveSurfer's decoder if the high-band context is unavailable.
async function decodeFullBand(blob: Blob): Promise<AudioBuffer | null> {
  try {
    const data = await blob.arrayBuffer();
    const ctx = new AudioContext({ sampleRate: 22050 });
    try {
      return await ctx.decodeAudioData(data);
    } finally {
      void ctx.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

/**
 * WaveSurfer custom renderer (replaces its normalised peak bars): rounded bars
 * at a fixed CSS pitch. Map RMS in dB on a per-track scale with a soft floor.
 * Drawn in canvas device pixels (ctx.canvas.width/height) like renderBarWaveform;
 * the fill colour is already set on ctx by wavesurfer (theme preset), and the
 * progress canvas is derived from it via source-in. Stats are per-file/global,
 * so zoom tiles line up; each tile measures RMS from its own sample slice.
 */
function drawRmsWaveform(
  peaks: WavePeaks,
  ctx: CanvasRenderingContext2D | null,
  stats: LoudnessStats,
): void {
  if (!ctx || !ctx.canvas || !peaks || peaks.length === 0) return;
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  if (!(width > 0) || !(height > 0)) return;

  const channels: ArrayLike<number>[] = [];
  let samples = Infinity;
  for (const ch of peaks) {
    if (ch && ch.length > 0) {
      channels.push(ch);
      if (ch.length < samples) samples = ch.length;
    }
  }
  if (channels.length === 0 || !Number.isFinite(samples) || samples <= 0) return;

  const pr = Math.max(1, window.devicePixelRatio || 1); // same pixel ratio as wavesurfer's renderer
  const pitch = BAR_PITCH_CSS * pr;
  const barWidth = BAR_WIDTH_CSS * pr;
  const radius = barWidth / 2;
  const bars = Math.max(1, Math.round(width / pitch));
  const span = stats.ceilDb - stats.floorDb;
  const maxHalf = Math.floor(height / 2);
  const minBar = Math.min(height, Math.max(2, 2 * pr)); // keep quiet-but-audible bars visible (~2 CSS px)
  const chCount = channels.length;
  const rounded = typeof ctx.roundRect === "function";

  ctx.beginPath();
  for (let b = 0; b < bars; b++) {
    // Contiguous, non-overlapping sample ranges: one linear pass over the slice.
    const s0 = Math.floor((b * samples) / bars);
    const s1 = Math.floor(((b + 1) * samples) / bars);
    if (s1 <= s0) continue;
    let sum = 0;
    for (let c = 0; c < chCount; c++) {
      const ch = channels[c];
      for (let i = s0; i < s1; i++) {
        const v = ch[i];
        sum += v * v;
      }
    }
    if (!(sum > 0)) continue; // exact silence → no bar
    const db = 10 * Math.log10(sum / ((s1 - s0) * chCount));
    // Soft floor keeps quieter intros visible instead of flattening them to silence.
    const level = (db - stats.floorDb) / span;
    const t = level < .18 ? .18 * Math.exp((level - .18) * span / 7) : Math.min(1, level);
    const total = Math.max(minBar, 2 * Math.round(t * maxHalf));
    const y = Math.round((height - total) / 2);
    const x = b * pitch;
    if (rounded) ctx.roundRect(x, y, barWidth, total, Math.min(radius, total / 2));
    else ctx.rect(x, y, barWidth, total);
  }
  ctx.fill();
  ctx.closePath();
}

const SHADOW_CSS = `
.scroll::-webkit-scrollbar { height: 6px; }
.scroll::-webkit-scrollbar-track { background: transparent; }
.scroll::-webkit-scrollbar-thumb { background: var(--line-strong, rgba(21,24,27,.28)); border-radius: 3px; }
.scroll { scrollbar-width: thin; scrollbar-color: var(--line-strong, rgba(21,24,27,.28)) transparent; }
.wrapper { cursor: crosshair; }
[part~="timeline"] { color: var(--ink-3, #666D6E) !important; font-family: "IBM Plex Mono", ui-monospace, monospace !important; font-size: 11px !important; letter-spacing: -0.2px; }
[part~="timeline-notch"] { border-left-color: var(--line, rgba(21,24,27,.16)) !important; opacity: .78 !important; }
[part~="timeline-notch-primary"] { border-left-color: var(--ink-3, #666D6E) !important; opacity: 1 !important; }
[part~="region"] { border-radius: 0 !important; }
.output-tail {
  position: absolute; top: 0; bottom: 0; right: 0; pointer-events: none; box-sizing: border-box;
  background: repeating-linear-gradient(135deg, transparent 0 5px, rgba(21,24,27,.23) 5px 6px), rgba(242,242,237,.62);
  box-shadow: inset 2px 0 var(--signal-deep);
}
.output-tail::before {
  content: ''; position: absolute; left: -4px; top: 0;
  border: 5px solid transparent; border-top: 8px solid var(--signal-deep);
}
[part~="region-handle-left"], [part~="region-handle-right"] { width: 10px !important; }
[part~="region-handle-left"] { border-left: 2px solid var(--signal, #E0442B) !important; }
[part~="region-handle-right"] { border-right: 2px solid var(--signal, #E0442B) !important; }
[part~="region-handle-left"]::after, [part~="region-handle-right"]::after { content: ""; position: absolute; top: 50%; width: 5px; height: 16px; margin-top: -8px; background: var(--signal, #E0442B); }
[part~="region-handle-left"]::after { left: -2px; border-radius: 0 2px 2px 0; }
[part~="region-handle-right"]::after { right: -2px; border-radius: 2px 0 0 2px; }
@media (hover: hover) and (pointer: fine) {
  [part~="region-handle-left"]:hover::after, [part~="region-handle-right"]:hover::after {
    height: 24px; margin-top: -12px; background: var(--signal-deep);
  }
}
`;

interface StageProps {
  blob: Blob;
  peaks?: Float32Array;
  extracting: boolean;
  pending: boolean;
  locked: boolean;
  output: OutputRange | null;
  stopSource: { current: (() => void) | null };
  stopPreview: { current: (() => void) | null };
  selection: EditSelection | null;
  groups: ChorusGroup[];
  chorusState: ChorusState;
  onReady: (duration: number) => void;
  onDecoded: (buffer: AudioBuffer) => void;
  onSelectionLive: (sel: Selection) => void;
  onSelectionCommit: (sel: EditSelection, group?: symbol) => void;
  onError: (message: string) => void;
}

export function Stage(props: StageProps) {
  const { blob, peaks, selection, groups, chorusState } = props;
  const [groupIndex, setGroupIndex] = useState(0);
  const group = groups[groupIndex];
  const candidates = group?.items ?? [];
  const cbRef = useRef(props);
  cbRef.current = props; // Long-lived player callbacks read the latest selection here.

  const hostRef = useRef<HTMLDivElement>(null);
  const { extracting, pending, locked, stopSource, stopPreview, output } = props;
  useEffect(() => {
    if (pending) return;
    const stop = () => {
      playIntentRef.current = false;
      wsRef.current?.pause();
    };
    stopSource.current = stop;
    if (locked) stop();
    return () => { if (stopSource.current === stop) stopSource.current = null; };
  }, [pending, locked, stopSource]);
  const wsRef = useRef<WaveSurfer | null>(null);
  const regionsRef = useRef<RegionsInstance | null>(null);
  const regionRef = useRef<Region | null>(null);
  const suppressRef = useRef(false);
  const loopRef = useRef(false);
  const playIntentRef = useRef(false);
  const readyRef = useRef(false);
  const loudnessRef = useRef<LoudnessStats | null>(null);

  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loop, setLoop] = useState(false);
  const [zoom, setZoom] = useState(1);
  type Audition = { edge: keyof Selection; original: boolean; range: Selection; end: number };
  const [audition, setAudition] = useState<Audition | null>(null);
  useEffect(() => {
    if (audition && (audition.range !== selection || audition.end !== output?.end)) stopSource.current?.();
  }, [audition, selection, output?.end, stopSource]);
  const guideRef = useRef<HTMLDivElement>(null);
  const anchorEdge = useRef<keyof Selection>("start");

  const playRange = useCallback((from: number, to?: number, edge: Audition | null = null) => {
    const ws = wsRef.current;
    if (!ws || !readyRef.current || cbRef.current.locked || cbRef.current.pending) return;
    stopPreview.current?.();
    playIntentRef.current = false;
    const playback = ws.play(from, to);
    playIntentRef.current = !edge;
    setAudition(edge);
    void playback.catch(() => { if (!ws.isPlaying()) setAudition(null); });
  }, [stopPreview]);

  // Re-arm the stop time without seeking when editing a playing selection.
  useEffect(() => {
    const ws = wsRef.current;
    if (!selection || !playIntentRef.current || !ws?.isPlaying()) return;
    const now = ws.getCurrentTime();
    if (now >= selection.end) {
      stopSource.current?.();
      ws.setTime(selection.end);
      return;
    }
    if (now < selection.start - .05) ws.setTime(selection.start);
    void ws.play(undefined, selection.end).catch(() => {
      if (wsRef.current === ws && !ws.isPlaying()) playIntentRef.current = false;
    });
  }, [selection, stopSource]);

  const applyZoom = useCallback((mode: "in" | "out" | "fit" | "all", pointerX?: number) => {
    const ws = wsRef.current, host = hostRef.current, sel = cbRef.current.selection;
    if (!ws || !host || !sel || !readyRef.current || cbRef.current.locked) return;
    const w = host.clientWidth, dur = ws.getDuration();
    if (!w || !dur) return;
    const current = ws.getWrapper().getBoundingClientRect().width / w;
    const factor = mode === "all" ? 1 : mode === "fit" ? .88 * dur / (sel.end - sel.start)
      : current * (mode === "in" ? 2 : .5);
    const next = Math.min(MAX_ZOOM, Math.max(1, factor));
    const edge = anchorEdge.current;
    const offset = pointerX ?? w * (mode === "fit" ? .5 : edge === "start" ? .2 : .8);
    const fraction = pointerX != null ? (ws.getScroll() + pointerX) / (current * w)
      : (mode === "fit" ? (sel.start + sel.end) / 2 : sel[edge]) / dur;
    if (guideRef.current) guideRef.current.hidden = true;
    ws.zoom(next === 1 ? 0 : w * next / dur);
    setZoom(next);
    requestAnimationFrame(() => {
      if (wsRef.current === ws) ws.setScroll(next === 1 ? 0 : Math.max(0, fraction * w * next - offset));
    });
  }, []);

  useEffect(() => {
    loopRef.current = loop;
  }, [loop]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();

    const regions = RegionsPlugin.create();
    const timeline = TimelinePlugin.create({
      height: 24,
      insertPosition: "beforebegin",
      formatTimeCallback: (s: number) => formatClock(s, 0),
    });

    const zone = host.parentElement!;
    const waveHeight = () => Math.max(1, zone.clientHeight - 24);
    const ws = WaveSurfer.create({
      container: host,
      height: waveHeight(),
      waveColor: v("--wave-color") || "#AEB3AE",
      progressColor: v("--ink") || "#15181B",
      cursorColor: v("--signal") || "#E0442B",
      cursorWidth: 1.5,
      // Use an integral pitch for tile alignment; drawRmsWaveform controls the actual bar width.
      barWidth: 1,
      barGap: BAR_PITCH_CSS - 1,
      normalize: false,
      fillParent: true,
      renderFunction: (peaks, ctx) => drawRmsWaveform(peaks, ctx, loudnessRef.current ?? FALLBACK_LOUDNESS),
      minPxPerSec: 0,
      interact: false,
      dragToSeek: false,
      autoScroll: true,
      plugins: [regions, timeline],
    });
    wsRef.current = ws;
    regionsRef.current = regions;

    const innerHost = host.firstElementChild as HTMLElement | null;
    const shadow = innerHost?.shadowRoot ?? null;
    if (shadow) {
      const style = document.createElement("style");
      style.textContent = SHADOW_CSS;
      shadow.appendChild(style);
    }

    // Click (no drag) anywhere on the waveform: seek there and start playing
    // from that point. Playback stops at the selection end when clicked before
    // it, otherwise runs to the end of the track. Moves > 3 px (region drag,
    // drag-selection) are not clicks; resize handles react from 1 px, so only
    // a perfectly still press on a handle counts as a click.
    let downX = 0;
    let downY = 0;
    let downActive = false;
    let downOnHandle = false;
    const guide = guideRef.current!;
    const label = guide.querySelector("span")!;
    const hideGuide = () => { guide.hidden = true; };
    const showGuide = (clientX: number, range?: Selection) => {
      const rect = host.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width - 1, clientX - rect.left));
      const wave = ws.getWrapper().getBoundingClientRect();
      if (!wave.width) return;
      const t = Math.max(0, Math.min(1, (clientX - wave.left) / wave.width)) * ws.getDuration();
      const text = range ? `${formatClock(range.start)} – ${formatClock(range.end)} · ${seconds1(range.end - range.start)} 秒` : formatClock(t);
      if (label.textContent !== text) label.textContent = text;
      guide.hidden = false;
      guide.classList.toggle("dragging", !!range);
      guide.style.transform = `translateX(${x}px)`;
      label.style.transform = x > rect.width / 2 ? "translateX(-100%)" : "";
    };
    const hover = (e: PointerEvent) => {
      if (!readyRef.current || downActive || e.pointerType === "touch" || cbRef.current.locked) return;
      showGuide(e.clientX);
    };
    const wheel = (e: WheelEvent) => {
      if (!readyRef.current || cbRef.current.locked || (!e.ctrlKey && !e.shiftKey)) return;
      e.preventDefault();
      if (downActive) return;
      const delta = e.deltaY || e.deltaX;
      if (!delta) return;
      if (e.ctrlKey) applyZoom(delta < 0 ? "in" : "out", e.clientX - host.getBoundingClientRect().left);
      else {
        hideGuide();
        ws.setScroll(Math.max(0, ws.getScroll() + delta * (e.deltaMode === 1 ? 16 : 1)));
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!e.isPrimary || e.button !== 0 || cbRef.current.locked) return;
      hideGuide();
      downActive = true;
      downX = e.clientX;
      downY = e.clientY;
      downOnHandle = e.composedPath().some(
        (el) => el instanceof Element && (el.getAttribute("part") ?? "").includes("region-handle"),
      );
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!downActive || !e.isPrimary) return;
      downActive = false;
      hideGuide();
      if (wsRef.current !== ws || !readyRef.current) return;
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (moved > (downOnHandle ? 0.5 : 3)) return;
      const dur = ws.getDuration();
      const rect = ws.getWrapper().getBoundingClientRect();
      if (!(dur > 0) || !(rect.width > 0)) return;
      const rel = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const t = rel * dur;
      const sel = cbRef.current.selection;
      playRange(t, sel && t < sel.end - 0.05 ? sel.end : undefined);
    };
    const onPointerCancel = () => { downActive = false; hideGuide(); };
    const events = new AbortController();
    const { signal } = events;
    // Keep the visible time range when resizing: WaveSurfer stores zoom in px/s.
    let lastWidth = zone.clientWidth;
    let lastDpr = window.devicePixelRatio;
    const resizeWave = () => {
      const width = zone.clientWidth;
      if (!width) return;
      const ratio = lastWidth ? width / lastWidth : 1;
      const dprChanged = lastDpr !== window.devicePixelRatio;
      lastWidth = width;
      lastDpr = window.devicePixelRatio;
      if (!readyRef.current || cbRef.current.pending) return;
      const height = waveHeight();
      const scale = ws.options.minPxPerSec || 0;
      if (scale && ratio !== 1) {
        const left = ws.getScroll() * ratio;
        ws.setOptions({ height, minPxPerSec: scale * ratio });
        ws.setScroll(left);
      } else if (height !== ws.options.height || dprChanged) ws.setOptions({ height });
    };
    const sizeObserver = new ResizeObserver(resizeWave);
    sizeObserver.observe(zone);
    const scaleListener = listen(TauriEvent.WINDOW_SCALE_FACTOR_CHANGED, () => {
      requestAnimationFrame(() => { if (!signal.aborted) resizeWave(); });
    }).catch(() => undefined);
    shadow?.addEventListener("contextrestored", () => {
      if (wsRef.current === ws && readyRef.current) ws.setOptions({ height: waveHeight() });
    }, { capture: true, signal });
    host.addEventListener("pointerdown", onPointerDown, { signal });
    host.addEventListener("pointermove", hover, { signal });
    host.addEventListener("pointerleave", hideGuide, { signal });
    host.addEventListener("wheel", wheel, { signal, passive: false });
    window.addEventListener("pointerup", onPointerUp, { signal });
    window.addEventListener("pointercancel", onPointerCancel, { signal });
    window.addEventListener("blur", onPointerCancel, { signal });
    ws.on("scroll", () => { if (!downActive) hideGuide(); });

    let cancelled = false;
    readyRef.current = false;
    loudnessRef.current = null;

    ws.on("play", () => setPlaying(true));
    ws.on("pause", () => {
      setAudition(null);
      const sel = cbRef.current.selection;
      const cur = ws.getCurrentTime();
      if (playIntentRef.current && loopRef.current && sel && Math.abs(cur - sel.end) < 0.22) {
        window.setTimeout(() => {
          if (!playIntentRef.current || wsRef.current !== ws) return;
          const s = cbRef.current.selection;
          if (!s) return;
          ws.setTime(s.start);
          void ws.play(s.start, s.end);
        }, 24);
        return;
      }
      playIntentRef.current = false;
      setPlaying(false);
    });
    // The readout shows tenths; the waveform cursor still follows the media clock.
    ws.on("timeupdate", (t) => setTime(round1(t)));
    const reportDecodeError = () => {
      if (!cancelled) cbRef.current.onError("音频解码失败，无法预览这个文件");
    };
    ws.on("error", reportDecodeError);

    regions.on("region-created", (region) => {
      if (suppressRef.current) return;
      if (cbRef.current.locked || cbRef.current.pending) { region.remove(); return; }
      const prev = regionRef.current;
      regionRef.current = region;
      if (prev && prev !== region) prev.remove();
      cbRef.current.onSelectionCommit({ start: region.start, end: region.end });
    });
    regions.on("region-update", (region, side) => {
      if (suppressRef.current || cbRef.current.locked || region !== regionRef.current) return;
      if (downActive) {
        anchorEdge.current = side ?? "start";
        const rect = ws.getWrapper().getBoundingClientRect();
        showGuide(rect.left + rect.width * region[anchorEdge.current] / ws.getDuration(), region);
      }
      cbRef.current.onSelectionLive({ start: region.start, end: region.end });
    });
    regions.on("region-updated", (region) => {
      if (suppressRef.current || cbRef.current.locked || region !== regionRef.current) return;
      cbRef.current.onSelectionCommit({ start: region.start, end: region.end });
    });

    (peaks ? Promise.resolve(null) : decodeFullBand(blob))
      .then(async analysis => {
        if (cancelled || wsRef.current !== ws) return;
        if (peaks) {
          await ws.loadBlob(blob, [peaks]);
        } else if (analysis) {
          await ws.loadBlob(blob, [displayRms(audioChannels(analysis))]);
        } else {
          await ws.loadBlob(blob);
        }
        if (cancelled || wsRef.current !== ws) return;
        const dur = ws.getDuration();
        if (!(dur > 0)) {
          cbRef.current.onError("音频是空的，无法预览");
          return;
        }
        setDuration(dur);
        setReady(true);
        readyRef.current = true;
        cbRef.current.onReady(dur);
        const buffer = ws.getDecodedData();
        if (buffer) {
          loudnessRef.current = computeLoudnessStats(buffer);
          if (!peaks) cbRef.current.onDecoded(analysis ?? buffer);
        }
      })
      .catch(reportDecodeError);

    return () => {
      cancelled = true;
      readyRef.current = false;
      playIntentRef.current = false;
      regionRef.current = null;
      wsRef.current = null;
      regionsRef.current = null;
      sizeObserver.disconnect();
      void scaleListener.then(off => off?.());
      events.abort();
      try {
        ws.destroy();
      } catch {
        /* already destroyed */
      }
    };
  }, [blob, peaks, applyZoom, playRange]);

  // Paint at the final visible width, not while the replacement track is hidden.
  useEffect(() => {
    const zone = hostRef.current?.parentElement;
    if (ready && !pending && zone) wsRef.current?.setOptions({ height: zone.clientHeight - 24 });
  }, [ready, pending]);

  useEffect(() => {
    if (!ready || pending) return;
    return regionsRef.current?.enableDragSelection({ ...REGION_OPTIONS }, 4);
  }, [ready, pending]);

  useEffect(() => {
    if (!readyRef.current || cbRef.current.pending) return;
    playIntentRef.current = false;
    wsRef.current?.stop();
    if (wsRef.current?.options.minPxPerSec) applyZoom("all");
  }, [extracting, applyZoom]);

  useEffect(() => {
    if (!ready || !selection) return;
    const regions = regionsRef.current;
    if (!regions) return;
    const reg = regionRef.current;
    if (!reg) {
      suppressRef.current = true;
      try {
        regionRef.current = regions.addRegion({
          start: selection.start,
          end: selection.end,
          ...REGION_OPTIONS,
        });
      } finally {
        suppressRef.current = false;
      }
      return;
    }
    if (
      Math.abs(reg.start - selection.start) > 0.004 ||
      Math.abs(reg.end - selection.end) > 0.004
    ) {
      reg.setOptions({ start: selection.start, end: selection.end });
    }
  }, [selection, ready, extracting]);

  // Attach to the actual region so zoom, pan and resize need no coordinate conversion.
  useEffect(() => {
    const region = regionRef.current?.element;
    if (!region) return;
    let tail = region.querySelector<HTMLElement>(".output-tail");
    if (!output?.excluded) { tail?.remove(); return; }
    if (!tail) {
      tail = document.createElement("div");
      tail.className = "output-tail";
      tail.setAttribute("aria-hidden", "true");
      region.prepend(tail);
    }
    tail.style.width = `${100 * output.excluded / (output.duration + output.excluded)}%`;
  }, [selection, ready, output]);

  const toggle = useCallback(() => {
    if (cbRef.current.locked || cbRef.current.pending) return;
    stopPreview.current?.();
    const ws = wsRef.current;
    const sel = cbRef.current.selection;
    if (!ws || !readyRef.current || !sel) return;
    if (ws.isPlaying()) {
      playIntentRef.current = false;
      ws.pause();
      return;
    }
    const cur = ws.getCurrentTime();
    const from = cur < sel.start + 0.04 || cur >= sel.end - 0.25 ? sel.start : cur;
    playRange(from, sel.end);
  }, [playRange]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable || t?.closest("input,textarea,select,button,a,[role='button']")) return;
      const ws = wsRef.current, sel = cbRef.current.selection;
      if (!ws || !sel || cbRef.current.locked || cbRef.current.pending) return;
      if (e.code === "Space") { e.preventDefault(); toggle(); return; }
      if (e.code !== "KeyI" && e.code !== "KeyO") return;
      if (document.querySelector('.preview-btn[aria-pressed="true"]')) return;
      e.preventDefault();
      const edge = e.code === "KeyI" ? "start" : "end";
      anchorEdge.current = edge;
      const next = markSelection(sel, edge, ws.getCurrentTime(), ws.getDuration());
      if (edge === "end") stopSource.current?.();
      cbRef.current.onSelectionCommit(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, stopSource]);

  const handleCandidateClick = (c: ChorusCandidate, active: boolean) => {
    const ws = wsRef.current;
    if (!ws || !ready || locked || pending) return;
    anchorEdge.current = "start";
    if (active) {
      stopPreview.current?.();
      playIntentRef.current = false;
      ws.stop();
      ws.setScroll(0);
      setPlaying(false);
      setAudition(null);
      props.onSelectionCommit({ start: 0, end: duration });
      return;
    }
    props.onSelectionCommit(c);
    playRange(c.start, Math.min(c.end, duration));
  };

  const [cutNote, setCutNote] = useState<{ range: Selection; text: string } | null>(null);
  const before = !extracting && !output?.excluded ? selection?.beforeCut : undefined;
  useEffect(() => {
    if (!cutNote) return;
    if (extracting || cutNote.range.start !== selection?.start || cutNote.range.end !== selection.end) {
      setCutNote(null);
      return;
    }
    const id = window.setTimeout(() => setCutNote(null), 3200);
    return () => window.clearTimeout(id);
  }, [cutNote, selection, extracting]);

  const adjustCut = () => {
    const ws = wsRef.current, buffer = ws?.getDecodedData();
    if (!ws || !buffer || !selection || locked || pending || extracting) return;
    const { start, end } = selection;
    const keep = (text: string) => setCutNote({ range: selection, text });
    if (isFullTrack(selection, duration)) return keep("请先选择一段音频");
    if (selection.beforeCut) return keep("已调整过，完整选段已保留");
    const candidate = groups.flatMap(g => g.items).find(c => c.start === start);
    const protectStart = !!candidate;
    const next = naturalCut(buffer.getChannelData(0), duration, selection, protectStart);
    const phraseEnd = candidate?.end === end ? candidate.phraseEnd : undefined;
    // Format limits belong to the output overlay, never to the edit history.
    if (phraseEnd) next.end = phraseEnd;
    const changes = [];
    if (next.start !== start) changes.push(`开头提前 ${seconds1(start - next.start)} 秒`);
    if (next.end !== end) changes.push(`选段结尾延后 ${seconds1(next.end - end)} 秒`);
    if (!changes.length) return keep(protectStart ? "保留副歌起点，句尾未找到明显停顿" : "附近没有明显停顿，选段未变");
    stopSource.current?.();
    stopPreview.current?.();
    ws.setTime(next.start);
    props.onSelectionCommit({ ...next, beforeCut: { start, end } });
    setCutNote({ range: next, text: changes.join("，") + " · Ctrl+Z 撤销" });
  };

  const edgeButtons = (edge: keyof Selection) => {
    const name = edge === "start" ? "开头" : "结尾";
    const compare = before && before[edge] !== selection?.[edge];
    const button = (original: boolean) => {
      const active = audition?.edge === edge && audition.original === original;
      const label = compare ? (original ? "原" : "新") + name : `试听${name}`;
      const range = selection && output && edgeRange(edge, { start: selection.start, end: output.end }, compare ? before : undefined, original);
      return <button type="button" className="ic-btn range-btn" disabled={!ready || !range || locked}
        aria-label={label} aria-pressed={active}
        title={range ? `${label} · 原声 ${formatClock(range.start)} – ${formatClock(range.end)}` : label}
        onClick={e => {
          if (e.detail) e.currentTarget.blur();
          if (!range || !selection || !output) return;
          if (active) { stopSource.current?.(); return; }
          anchorEdge.current = edge;
          playRange(range.start, range.end, { edge, original, range: selection, end: output.end });
        }}>{compare ? label : edge === "start" ? "听头" : "听尾"}</button>;
    };
    return compare ? <div className="edge-pair" role="group" aria-label={`${name}原声对比`}>{button(true)}{button(false)}</div> : button(false);
  };

  return (
    <section className={pending ? "stage pending" : "stage"} inert={locked || pending} aria-label="波形与试听">
      <div className="stage-inner">
        <div className="wave-zone">
          <div className="wave-host" ref={hostRef} />
          <div className="wave-guide" ref={guideRef} hidden aria-hidden="true"><span /></div>
          {!ready && <div className="wave-wait">正在载入波形</div>}
        </div>

        <div className="transport">
          <button
            type="button"
            className="play-btn"
            data-playing={playing}
            onClick={(e) => {
              if (e.detail) e.currentTarget.blur();
              toggle();
            }}
            disabled={!ready}
            aria-label={playing ? "暂停" : extracting ? "播放音轨" : "播放选段"}
            title={playing ? "暂停（空格）" : extracting ? "播放音轨（空格）" : "播放选段（空格）"}
          >
            {playing ? <PauseIcon size={17} /> : <PlayIcon size={18} />}
          </button>
          <div className="clock">
            <span className="clock-now">{formatClock(time)}</span>
            <span className="clock-total">/ {formatClock(duration)}</span>
          </div>
          <div className="transport-side">
            {!extracting && <div className="cut-control">
              <button type="button" className="ic-btn range-btn" disabled={!ready || !selection || locked}
                title="向外寻找附近的停顿，保留副歌起点；可按 Ctrl+Z 撤销"
                onClick={e => { if (e.detail) e.currentTarget.blur(); adjustCut(); }}>自然切点</button>
              {cutNote && <span className="field-feedback" role="status">{cutNote.text}</span>}
            </div>}
            {edgeButtons("start")}
            {edgeButtons("end")}
            <button
              type="button"
              className="ic-btn"
              aria-label="循环试听"
              aria-pressed={loop}
              title="循环试听"
              onClick={(e) => {
                if (e.detail) e.currentTarget.blur();
                setLoop((v) => !v);
              }}
              disabled={!ready}
            >
              <LoopIcon size={16} />
            </button>
            <div className="zoom">
              {(["fit", "all", "out", "in"] as const).map((mode, i) => {
                const name = ["显示完整选区", "恢复全曲", "缩小波形", "放大波形"][i];
                return <button key={mode} type="button" className={`ic-btn ${i < 2 ? "range-btn" : "zoombox"}`}
                  aria-label={name} title={i < 2 ? name : `${name}（Ctrl + 滚轮缩放，Shift + 滚轮平移）`}
                  disabled={!ready || (mode === "in" && zoom >= MAX_ZOOM) || ((mode === "out" || mode === "all") && zoom <= 1)}
                  onClick={e => { if (e.detail) e.currentTarget.blur(); applyZoom(mode); }}>
                  {mode === "fit" ? "选区" : mode === "all" ? "全曲" : mode === "out" ? <MinusIcon size={13} /> : <PlusIcon size={13} />}
                </button>;
              })}
            </div>
          </div>
        </div>

        {selection && <SelectionBar selection={selection} duration={duration} locked={locked}
          cutoff={output?.excluded ? output.end : undefined} onCommit={props.onSelectionCommit} />}

        {extracting && selection && <div className="video-range">
          {isFullTrack(selection, duration)
            ? <strong>完整音轨</strong>
            : <><strong>仅导出选段</strong><button type="button" className="link-btn" onClick={e=>{
                if (e.detail) e.currentTarget.blur();
                stopSource.current?.();
                props.onSelectionCommit({ start: 0, end: duration });
                applyZoom("all");
              }}>恢复完整音轨</button></>}
        </div>}
        {!extracting && <div className="cands" aria-live="polite">
          {peaks && <span className="cands-state">长视频不自动找副歌，可拖动波形或输入时间裁剪</span>}
          {chorusState === "analyzing" && (
            <span className="cands-state">
              <i className="pulse" />
              正在找副歌
            </span>
          )}
          {candidates.map((c, i) => {
            const active = selection?.start === c.start && selection.end === c.end;
            return (
              <button
                key={`${i}-${c.start}`}
                type="button"
                className="chip cand"
                aria-pressed={active}
                title={active ? "取消候选，回到曲首" : `试听 ${formatClock(c.start)} – ${formatClock(c.end)}`}
                onClick={(e) => {
                  if (e.detail) e.currentTarget.blur();
                  handleCandidateClick(c, active);
                }}
              >
                <span className="candidate-mark" aria-hidden="true">{active && <CheckIcon size={14} />}</span>
                <span className="chip-label">候选 {i + 1}</span>
                <span className="chip-time">{formatClock(c.start)}</span>
              </button>
            );
          })}
          {groups.length > 1 && (
            <button type="button" className="refresh-cands" data-pages={groups.length}
              disabled={!ready || pending || locked}
              aria-label={`换一组副歌候选，当前${group.label}，第 ${groupIndex+1} 组，共 ${groups.length} 组`}
              title={`下一组：${groups[(groupIndex+1)%groups.length].label} · 保留当前选区`}
              onClick={e => {
                if (e.detail) e.currentTarget.blur();
                setGroupIndex(i => (i+1)%groups.length);
              }}>
              <span className="method">{group.label}</span><RefreshIcon />换一组
              <span className="index">{groupIndex+1}/{groups.length}</span>
            </button>
          )}
          {chorusState === "none" && <span className="cands-state">未找到明显副歌</span>}
          {chorusState === "failed" && <span className="cands-state">副歌分析失败</span>}
        </div>}
      </div>
    </section>
  );
}
