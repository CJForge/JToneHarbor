import { invoke } from "@tauri-apps/api/core";
import { previewRms } from "./waveform";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  ExportProgress,
  ExportRequest,
  ExportResult,
  MediaInfo,
} from "./types";

export function errText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "操作失败，请再试一次";
}

export function openMedia(path: string, track = 0): Promise<MediaInfo> {
  return invoke<MediaInfo>("open_media", { path, track });
}

export function retainPreview(wavPath: string): Promise<void> {
  return invoke("retain_preview", { wavPath });
}

export async function readPreview({ wavPath, pcmOffset, durationSec, hasVideo }: MediaInfo, isCurrent: () => boolean) {
  const rms = hasVideo && durationSec > 900 && pcmOffset != null ? previewRms(durationSec) : null;
  const chunks: Blob[] = [];
  let offset = 0;
  while (isCurrent()) {
    const bytes = await invoke<ArrayBuffer>("read_preview", { wavPath, offset });
    if (!bytes.byteLength) break;
    if (rms) rms.push(new Int16Array(bytes, offset === 0 ? pcmOffset! : 0));
    chunks.push(new Blob([bytes]));
    offset += bytes.byteLength;
  }
  return { blob: new Blob(chunks, { type: "audio/wav" }), peaks: isCurrent() ? rms?.finish() : undefined };
}

export function defaultOutputDir(): Promise<string> {
  return invoke<string>("default_output_dir");
}

export function getStartupFile(): Promise<string | null> {
  return invoke<string | null>("get_startup_file");
}

export function exportRingtone(req: ExportRequest): Promise<ExportResult> {
  return invoke<ExportResult>("export_ringtone", { req });
}

export async function previewRingtone(req: ExportRequest): Promise<Blob> {
  const data = await invoke<ArrayBuffer>("preview_ringtone", { req });
  return new Blob([data], { type: "audio/wav" });
}

export function cancelExport(id: string): Promise<void> {
  return invoke<void>("cancel_export", { id });
}

export function revealInFolder(path: string): Promise<void> {
  return invoke<void>("reveal_in_folder", { path });
}

// Tauri may finish registering after React has already unmounted the listener.
export function disposeListener(registration: Promise<UnlistenFn>): () => void {
  let unlisten: UnlistenFn | undefined;
  let cancelled = false;
  registration.then(fn => {
    if (cancelled) fn();
    else unlisten = fn;
  }).catch(() => undefined);
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

export function onExportProgress(cb: (p: ExportProgress) => void): Promise<UnlistenFn> {
  return listen<ExportProgress>("export-progress", (event) => cb(event.payload));
}

function firstPath(picked: string | string[] | null): string | null {
  return (Array.isArray(picked) ? picked[0] : picked) ?? null;
}

export async function pickMediaFile(): Promise<string | null> {
  const picked = await open({
    title: "选择歌曲或视频",
    multiple: false,
    directory: false,
  });
  return firstPath(picked);
}

export async function pickDirectory(defaultPath?: string): Promise<string | null> {
  const picked = await open({
    title: "选择保存位置",
    directory: true,
    multiple: false,
    defaultPath,
  });
  return firstPath(picked);
}

export function onFileDrop(cb: (path: string) => void, setOver: (over: boolean) => void): Promise<UnlistenFn> {
  return getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "enter" || p.type === "over") {
      setOver(true);
    } else if (p.type === "drop") {
      setOver(false);
      const first = p.paths?.[0];
      if (first) cb(first);
    } else {
      setOver(false);
    }
  });
}
