import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PRESETS,
  PRESET_ORDER,
  isFullTrack,
  GAIN_OPTIONS,
  type OutputRange,
  type PresetId,
} from "../lib/presets";
import { fileStem, formatClock, MIN_CLIP_SEC, seconds1 } from "../lib/format";
import type { ExportRequest, ExportResult, MediaInfo, Selection } from "../lib/types";
import {
  cancelExport,
  defaultOutputDir,
  disposeListener,
  errText,
  exportRingtone,
  onExportProgress,
  pickDirectory,
  previewRingtone,
  revealInFolder,
} from "../lib/tauri";
import { CheckIcon, ChevronIcon, PlayIcon } from "./Icons";
import { EditField } from "./EditField";

type ExportPhase =
  | { kind: "idle" }
  | { kind: "running"; id: string; fraction: number; cancelling: boolean }
  | { kind: "success"; result: ExportResult }
  | { kind: "error"; message: string };

interface ExportPanelProps {
  extracting: boolean;
  output: OutputRange;
  presetId: PresetId;
  setPresetId: (id: PresetId) => void;
  onRunning: (busy: boolean) => void;
  stopSource: { current: (() => void) | null };
  stopPreview: { current: (() => void) | null };
  switching: boolean;
  info: MediaInfo;
  selection: Selection;
}

const OUTPUT_DIR_KEY = "jtoneharbor.outputDir";

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

export function ExportPanel({ info, selection, output, presetId, setPresetId, extracting,
  onRunning, stopSource, stopPreview, switching }: ExportPanelProps) {
  const [clipBitrate, setClipBitrate] = useState<number>(PRESETS.mp3.defaultBitrate ?? 192);
  const [fullBitrate, setFullBitrate] = useState<number>(PRESETS.mp3.defaultBitrate ?? 192);
  const bitrate = extracting ? fullBitrate : clipBitrate;
  const setBitrate = extracting ? setFullBitrate : setClipBitrate;
  const [copy, setCopy] = useState(false);
  const copyExt = info.codec === "aac" ? "m4a" : info.codec === "mp3" ? "mp3" : info.codec === "opus" ? "ogg" : null;
  const entire = extracting && isFullTrack(selection, info.durationSec);
  const raw = entire && copy ? copyExt : null;
  const outputPreset = raw ?? presetId;
  const ext = outputPreset.toUpperCase();
  const [channels, setChannels] = useState<1 | 2>(2);
  const [fadeIn, setFadeIn] = useState(0.2);
  const [fadeOut, setFadeOut] = useState(1.2);
  const [gainDb, setGainDb] = useState(0);
  const [outputDir, setOutputDir] = useState("");
  const [phase, setPhase] = useState<ExportPhase>({ kind: "idle" });

  const preset = PRESETS[presetId];
  const running = phase.kind === "running";
  const { duration: effectiveDur, excluded } = output;
  const longPreview = (entire ? info.durationSec : effectiveDur) > 900;
  const audio = useRef<HTMLAudioElement>(null);
  const job = useRef<string | null>(null);
  const [listen, setListen] = useState<"idle" | "loading" | "playing">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [listenError, setListenError] = useState("");
  const effChannels: 1 | 2 = preset.forceMono ? 1 : extracting ? (info.channels === 1 ? 1 : 2) : channels;

  useEffect(() => {
    setPhase((prev) => (prev.kind === "running" || prev.kind === "idle" ? prev : { kind: "idle" }));
    stopPreview.current?.();
    setListenError("");
  }, [extracting, raw, selection.start, selection.end, presetId, bitrate, channels, fadeIn, fadeOut, gainDb, outputDir, stopPreview]);

  useEffect(() => {
    let cancelled = false;
    let saved: string | null;
    try {
      saved = localStorage.getItem(OUTPUT_DIR_KEY);
    } catch {
      saved = null;
    }
    if (saved) {
      setOutputDir(saved);
      return;
    }
    void defaultOutputDir()
      .then((dir) => {
        if (!cancelled) setOutputDir(dir);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => disposeListener(onExportProgress((p) => {
    setPhase((prev) => {
      if (prev.kind !== "running" || prev.id !== p.id) return prev;
      const fraction = Math.max(prev.fraction, Math.min(1, Math.max(0, p.fraction)));
      return { ...prev, fraction };
    });
  })), []);

  const choosePreset = (id: PresetId) => {
    if (running) return;
    if (extracting) setCopy(false);
    if (id === presetId) return;
    const p = PRESETS[id];
    setPresetId(id);
    if (p.bitrates) setBitrate(p.defaultBitrate ?? p.bitrates[0]);
  };

  const request = (id: string, dir: string): ExportRequest => ({
      id,
      wavPath: info.wavPath,
      nameBase: fileStem(info.name),
      outputDir: dir,
      startSec: selection.start,
      endSec: entire ? info.durationSec : selection.end,
      preset: outputPreset,
      whole: entire,
      source: raw ? { path: info.path, track: info.track } : undefined,
      bitrateKbps: !raw && preset.bitrates ? bitrate : null,
      channels: effChannels,
      fadeInSec: extracting ? 0 : fadeIn,
      fadeOutSec: extracting ? 0 : fadeOut,
      gainDb: extracting ? 0 : gainDb,
  });

  useEffect(() => {
    const player = audio.current!;
    const stop = () => {
      const id = job.current;
      if (!id) return;
      job.current = null;
      if (!player.hasAttribute("src")) void cancelExport(id).catch(() => undefined);
      else {
        player.pause();
        URL.revokeObjectURL(player.src);
        player.removeAttribute("src");
        player.load();
      }
      setListen("idle");
      setElapsed(0);
    };
    stopPreview.current = stop;
    const key = (e: KeyboardEvent) => {
      if (job.current && (e.key === "Escape" || (e.code === "Space" && !(e.target as Element)?.closest?.("input,button,select,textarea")))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        stop();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      stop();
      stopPreview.current = null;
    };
  }, [stopPreview]);

  const togglePreview = async () => {
    if (job.current) { stopPreview.current?.(); return; }
    if (running || switching) return;
    stopSource.current?.();
    const id = newId();
    job.current = id;
    setListenError("");
    setListen("loading");
    try {
      const blob = await previewRingtone(request(id, ""));
      if (job.current !== id || !audio.current) return;
      const player = audio.current;
      player.src = URL.createObjectURL(blob);
      await player.play();
      if (job.current === id) setListen("playing");
    } catch (e) {
      if (job.current !== id) return;
      stopPreview.current?.();
      setListenError(errText(e));
    }
  };

  const cancelPending = useRef(false);
  const keyboardExport = useRef(false);
  const action = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (keyboardExport.current && document.activeElement === document.body) {
      action.current?.focus({ preventScroll: true });
    }
    if (!running) keyboardExport.current = false;
  }, [running]);
  const handleExport = async () => {
    if (running || switching) return;
    cancelPending.current = false;
    stopPreview.current?.();
    setListenError("");
    const id = newId();
    const payload = request(id, outputDir);
    onRunning(true);
    setPhase({ kind: "running", id, fraction: 0, cancelling: false });
    try {
      if (!payload.outputDir) {
        payload.outputDir = await defaultOutputDir();
        setOutputDir(payload.outputDir);
      }
      if (cancelPending.current) { setPhase({ kind: "idle" }); return; }
      const result = await exportRingtone(payload);
      setPhase((prev) =>
        prev.kind === "running" && prev.id === id ? { kind: "success", result } : prev,
      );
    } catch (error) {
      const message = errText(error);
      setPhase((prev) => {
        if (!(prev.kind === "running" && prev.id === id)) return prev;
        return message.includes("取消") ? { kind: "idle" } : { kind: "error", message };
      });
    } finally {
      onRunning(false);
    }
  };

  const handleCancel = () => {
    if (phase.kind !== "running" || phase.cancelling) return;
    const id = phase.id;
    cancelPending.current = true;
    setPhase({ ...phase, cancelling: true });
    void cancelExport(id).catch(() => undefined);
  };

  const chooseDir = async () => {
    try {
      const dir = await pickDirectory(outputDir || undefined);
      if (dir && dir !== outputDir) {
        setOutputDir(dir);
        try {
          localStorage.setItem(OUTPUT_DIR_KEY, dir);
        } catch {
          /* storage unavailable; keep in-memory choice */
        }
      }
    } catch (error) {
      setPhase({ kind: "error", message: errText(error) });
    }
  };

  const openFolder = (path: string) => {
    void revealInFolder(path).catch((error) => {
      setPhase({ kind: "error", message: errText(error) });
    });
  };

  const bitrateOptions = preset.bitrates?.map((b) => ({ value: String(b), label: `${b}k` }));
  const channelOptions = [
    { value: "2", label: "立体声" },
    { value: "1", label: "单声道" },
  ];
  const gainOptions = GAIN_OPTIONS.map((g) => ({ value: String(g.db), label: g.label }));

  let note: ReactNode = null;
  if (listenError) {
    note = <span className="note-err">{listenError}</span>;
  } else if (listen === "playing") {
    note = <span className="note-ok">{ext}　{formatClock(elapsed)} / {formatClock(effectiveDur)}</span>;
  } else if (phase.kind === "success") {
    note = (
      <>
        <span className="note-ok">
          <CheckIcon size={13} />
          <span className="note-text" title={phase.result.outputPath}>已保存 {phase.result.fileName}</span>
        </span>
        <button
          type="button"
          className="link-btn"
          onClick={(e) => {
            if (e.detail) e.currentTarget.blur();
            openFolder(phase.result.outputPath);
          }}
        >
          打开文件夹
        </button>
      </>
    );
  } else if (phase.kind === "error") {
    note = <span className="note-err">{phase.message}</span>;
  } else if (extracting && !entire && copy) {
    note = <span className="note-warn">裁剪后将转码为 {ext}</span>;
  } else if (excluded > 0) {
    note = (
      <span className="note-warn">
        仅导出前 {preset.maxSec} 秒，斜线区不导出
      </span>
    );
  }

  return (
    <aside className="side" inert={switching} aria-label="成品与导出">
      <div className="fmt-grid" role="group" aria-label="输出格式">
        {extracting && copyExt && <button type="button" className={`tile copy-track${raw ? ' is-on' : ''}`}
          aria-pressed={!!raw} disabled={running || !entire} title={entire ? "直接复制原始音频，不重新编码" : "恢复完整音轨后可用"}
          onClick={e=>{if(e.detail) e.currentTarget.blur(); setCopy(true);}}>
          <span className="tile-title">原音轨</span>
          <span className="tile-spec">{entire ? `${copyExt.toUpperCase()} · 不转码` : '仅限整轨'}</span>
        </button>}
        {PRESET_ORDER.filter(id => !extracting || PRESETS[id].maxSec === null).map((id) => {
          const p = PRESETS[id];
          const active = !raw && id === presetId;
          return (
            <button
              key={id}
              type="button"
              className={`tile${active ? " is-on" : ""}`}
              aria-pressed={active}
              disabled={running}
              onClick={(e) => {
                if (e.detail) e.currentTarget.blur();
                choosePreset(id);
              }}
            >
              <span className="tile-title">{extracting ? p.ext.toUpperCase() : p.title}</span>
              <span className="tile-spec">{p.spec}</span>
            </button>
          );
        })}
      </div>

      {raw ? <div className="params copy-summary">
        <strong>{info.codec.toUpperCase()} → {ext}</strong>
        <small>{info.sampleRate / 1000} kHz · {info.channels} 声道 · 保留原编码</small>
      </div> : <div className="params">
        <div className={`param-row ${extracting ? 'cols-2' : 'cols-3'}`}>
          {bitrateOptions ? (
            <SelectField
              label="码率"
              value={String(bitrate)}
              options={bitrateOptions}
              disabled={running}
              onChange={(v) => setBitrate(Number(v))}
            />
          ) : (
            <div className="param">
              <span className="param-label">码率</span>
              <span className="param-control is-fixed">{preset.fixedSpec}</span>
            </div>
          )}
          {extracting ? <div className="param">
            <span className="param-label">声道</span>
            <span className="param-control is-fixed">{effChannels === 1 ? "单声道" : "立体声"}</span>
          </div> : <SelectField
            label="声道"
            value={String(effChannels)}
            options={channelOptions}
            disabled={running || preset.forceMono}
            onChange={(v) => setChannels(Number(v) === 1 ? 1 : 2)}
          />}
          {!extracting && <SelectField
            label="音量"
            value={String(gainDb)}
            options={gainOptions}
            disabled={running}
            onChange={(v) => setGainDb(Number(v))}
          />}
        </div>
        {!extracting && <div className="param-row cols-2">
          <EditField label="淡入" value={fadeIn} min={0} max={10} disabled={running} onCommit={setFadeIn} />
          <EditField label="淡出" value={fadeOut} min={0} max={10} disabled={running} onCommit={setFadeOut} />
        </div>}
      </div>}

      <footer className="side-foot">
        <audio ref={audio} className="preview-audio" hidden
          onTimeUpdate={e => setElapsed(e.currentTarget.currentTime)}
          onEnded={() => stopPreview.current?.()}
          onError={e => {
            if (job.current && e.currentTarget.hasAttribute("src")) {
              stopPreview.current?.();
              setListenError("无法播放成品，请重试");
            }
          }} />
        <button type="button" className="preview-btn" aria-pressed={listen !== "idle"}
          disabled={running || longPreview || effectiveDur < MIN_CLIP_SEC - 1e-9}
          title={longPreview ? "可用波形下方的播放键听原声，或将选段缩至 15 分钟内试听成品。导出不受影响。" : undefined}
          onClick={e => { if (e.detail) e.currentTarget.blur(); void togglePreview(); }}>
          {listen === "idle" ? <PlayIcon /> : <b aria-hidden="true" />}
          {longPreview ? "成品试听限 15 分钟" : listen === "idle" ? "试听成品" : listen === "loading" ? "取消生成" : "停止试听"}
          {listen === "playing" && <i aria-hidden="true" style={{ transform: `scaleX(${Math.min(1, elapsed / effectiveDur)})` }} />}
        </button>
        <div className="export-row">
          {phase.kind === "running" ? (
            <>
              <div
                className="export-btn is-running"
                role="progressbar"
                aria-label="导出进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(phase.fraction * 100)}
              >
                <span>导出中</span>
                <span className="pct">{Math.round(phase.fraction * 100)}%</span>
                <i className="bar" style={{ transform: `scaleX(${phase.fraction})` }} />
              </div>
              <button
                type="button"
                ref={action}
                className="cancel-btn"
                onClick={handleCancel}
                disabled={phase.cancelling}
              >
                {phase.cancelling ? "取消中" : "取消"}
              </button>
            </>
          ) : (
            <button
              type="button"
              ref={action}
              className="export-btn"
              onClick={(e) => {
                keyboardExport.current = e.detail === 0;
                void handleExport();
              }}
              disabled={effectiveDur < MIN_CLIP_SEC - 1e-9}
            >
              {extracting ? `${raw ? "提取" : "导出"} ${ext} · ${formatClock(effectiveDur)}` : `导出 ${ext} · ${seconds1(effectiveDur)} 秒`}
            </button>
          )}
        </div>

        <div className="note" role="status" aria-live={listen === "playing" ? "off" : "polite"}>
          {note}
        </div>

        <div className="dir-row">
          <span className="dir-label">保存到</span>
          <span className="dir-path" title={outputDir}>
            {shortPath(outputDir)}
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={(e) => {
              if (e.detail) e.currentTarget.blur();
              void chooseDir();
            }}
            disabled={running}
          >
            更改
          </button>
        </div>
      </footer>
    </aside>
  );
}

function shortPath(p: string): string {
  if (!p) return "…";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return p;
  return `…\\${parts.slice(-2).join("\\")}`;
}

interface SelectFieldProps {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  disabled?: boolean;
  onChange: (v: string) => void;
}

function SelectField({ label, value, options, disabled, onChange }: SelectFieldProps) {
  return (
    <label className={`param${disabled ? " is-disabled" : ""}`}>
      <span className="param-label">{label}</span>
      <span className="param-control">
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          aria-label={label}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronIcon size={10} />
      </span>
    </label>
  );
}
