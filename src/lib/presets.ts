import { round1 } from "./format";

export type PresetId = "mp3" | "m4r" | "m4a" | "ogg" | "amr" | "wav";

export interface Preset {
  id: PresetId;
  /** Tile title, e.g. "Android MP3" */
  title: string;
  /** Tile spec, e.g. "兼容最广" */
  spec: string;
  /** Output file extension, lowercase */
  ext: PresetId;
  maxSec: number | null;
  bitrates: number[] | null;
  defaultBitrate: number | null;
  /** Shown in the quality field when bitrates is null */
  fixedSpec: string | null;
  forceMono: boolean;
}

/** Order matches the 2 × 3 tile grid in the export panel. */
export const PRESET_ORDER: PresetId[] = ["mp3", "m4r", "m4a", "ogg", "amr", "wav"];

export const PRESETS: Record<PresetId, Preset> = {
  mp3: {
    id: "mp3",
    title: "Android MP3",
    spec: "兼容最广",
    ext: "mp3",
    maxSec: null,
    bitrates: [128, 192, 320],
    defaultBitrate: 192,
    fixedSpec: null,
    forceMono: false,
  },
  m4r: {
    id: "m4r",
    title: "iPhone 铃声",
    spec: "M4R · ≤40 秒",
    ext: "m4r",
    maxSec: 40,
    bitrates: [128, 192, 256],
    defaultBitrate: 256,
    fixedSpec: null,
    forceMono: false,
  },
  m4a: {
    id: "m4a",
    title: "Android M4A",
    spec: "AAC · 体积小",
    ext: "m4a",
    maxSec: null,
    bitrates: [128, 192, 256],
    defaultBitrate: 192,
    fixedSpec: null,
    forceMono: false,
  },
  ogg: {
    id: "ogg",
    title: "Android OGG",
    spec: "Vorbis · 开源",
    ext: "ogg",
    maxSec: null,
    bitrates: [128, 160, 224],
    defaultBitrate: 160,
    fixedSpec: null,
    forceMono: false,
  },
  amr: {
    id: "amr",
    title: "功能机 AMR",
    spec: "8kHz · ≤30 秒",
    ext: "amr",
    maxSec: 30,
    bitrates: null,
    defaultBitrate: null,
    fixedSpec: "12.2k",
    forceMono: true,
  },
  wav: {
    id: "wav",
    title: "无损 WAV",
    spec: "PCM · 16bit",
    ext: "wav",
    maxSec: null,
    bitrates: null,
    defaultBitrate: null,
    fixedSpec: "16-bit",
    forceMono: false,
  },
};

export interface GainOption {
  db: number;
  label: string;
}

export const GAIN_OPTIONS: GainOption[] = [
  { db: 0, label: "原始" },
  { db: 4, label: "+4 dB" },
  { db: 8, label: "+8 dB" },
];

export function exportDuration(selDur: number, preset: Preset): number {
  const d = Math.max(0, selDur);
  return preset.maxSec == null ? d : Math.min(d, preset.maxSec);
}

export function isFullTrack(sel: { start: number; end: number }, duration: number) {
  return sel.start === 0 && (sel.end === duration || sel.end === round1(duration));
}

export function outputRange(sel: { start: number; end: number }, id: PresetId) {
  const millis = (s: number) => Math.round(s * 1000) / 1000;
  const length = millis(sel.end - sel.start);
  const duration = exportDuration(length, PRESETS[id]);
  return { duration, end: millis(sel.start + duration), excluded: millis(length - duration) };
}

export type OutputRange = ReturnType<typeof outputRange>;
