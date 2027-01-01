import type { MediaInfo } from "../lib/types";
import { codecLabel, formatClock } from "../lib/format";
import { RedoIcon, RingMark, UndoIcon } from "./Icons";

interface TopBarProps {
  info: MediaInfo | null;
  canUndo: boolean;
  canRedo: boolean;
  onPick?: () => void;
  extracting: boolean;
  onMode: (extracting: boolean) => void;
  onTrack: (index: number) => void;
  onUndo: () => void;
  onRedo: () => void;
}

export function TopBar({ info, canUndo, canRedo, onPick, onUndo, onRedo, extracting, onMode, onTrack }: TopBarProps) {
  let meta = "";
  if (info) {
    const khz = (info.sampleRate / 1000).toFixed(1).replace(/\.0$/, "");
    meta = `${formatClock(info.durationSec, 0)} · ${codecLabel(info)} · ${khz} kHz${info.hasVideo ? " · 视频音轨" : ""}`;
  }
  return (
    <header className="topbar">
      <div className="brand" title="JToneHarbor · 铃声台 | CJForge">
        <RingMark size={17} />
        <span>铃声台</span>
      </div>
      {info && (
        <div className="filebar">
          <span className="fname" title={info.path}>
            {info.name}
          </span>
          <span className="fmeta" title={meta}>
            {meta}
          </span>
          {info.hasVideo && info.audioTracks.length > 1 && (
            <select aria-label="选择音轨" className="video-track" value={info.track} disabled={!onPick}
              title={info.audioTracks[info.track]} onChange={e=>onTrack(Number(e.target.value))}>
              {info.audioTracks.map((label,i)=><option key={i} value={i}>{label}</option>)}
            </select>
          )}
          <button type="button" className="link-btn" title="换文件（Ctrl+O）" aria-keyshortcuts="Control+O" disabled={!onPick} onClick={onPick}>
            换文件
          </button>
        </div>
      )}
      {info?.hasVideo && (
        <div className="video-mode" role="group" aria-label="视频用途">
          {[true, false].map(value => <button key={String(value)} type="button" aria-pressed={extracting === value}
            disabled={!onPick} onClick={e=>{if (e.detail) e.currentTarget.blur(); onMode(value);}}>
            {value ? "视频取音" : "制作铃声"}
          </button>)}
        </div>
      )}
      {info && (
        <div className="top-actions">
          <button
            type="button"
            className="ic-btn"
            aria-label="撤销"
            title="撤销（Ctrl+Z）"
            aria-keyshortcuts="Control+Z"
            onClick={e => { if (e.detail) e.currentTarget.blur(); onUndo(); }}
            disabled={!canUndo}
          >
            <UndoIcon size={16} />
          </button>
          <button
            type="button"
            className="ic-btn"
            aria-label="重做"
            title="重做（Ctrl+Y）"
            aria-keyshortcuts="Control+Y Control+Shift+Z"
            onClick={e => { if (e.detail) e.currentTarget.blur(); onRedo(); }}
            disabled={!canRedo}
          >
            <RedoIcon size={16} />
          </button>
        </div>
      )}
    </header>
  );
}
