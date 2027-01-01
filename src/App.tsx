import { useCallback, useEffect, useRef, useState } from "react";
import { TopBar } from "./components/TopBar";
import { EmptyState } from "./components/EmptyState";
import { Stage, type ChorusState } from "./components/Stage";
import { outputRange, type PresetId } from "./lib/presets";
import { ExportPanel } from "./components/ExportPanel";
import { RingMark } from "./components/Icons";
import type { ChorusGroup } from "./lib/chorus";
import { analyzeChorus, resetChorus } from "./lib/chorusClient";
import { clampSelection, MIN_CLIP_SEC } from "./lib/format";
import { audioChannels } from "./lib/waveform";
import type { EditSelection, MediaInfo, Selection } from "./lib/types";
import {
  disposeListener,
  errText,
  getStartupFile,
  onFileDrop,
  openMedia,
  pickMediaFile,
  readPreview,
  retainPreview,
} from "./lib/tauri";

interface Track {
  info: MediaInfo;
  blob: Blob;
  peaks?: Float32Array;
  trackSwitch: boolean;
  key: number;
}

type EditHistory = { stack: EditSelection[]; index: number };

function isEditing(element: HTMLElement | null) {
  return !!element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT" || element.isContentEditable);
}

export default function App() {
  const [track, setTrack] = useState<Track | null>(null);
  const [loadingName, setLoadingName] = useState("");
  const [loadError, setLoadError] = useState<{ name: string; message: string } | null>(null);

  const durationRef = useRef(0);
  const [selection, setSelection] = useState<EditSelection | null>(null);
  const historyRef = useRef<EditHistory>({ stack: [], index: -1 });
  const trackEdits = useRef(new Map<string, { clip: EditHistory | null; extract: EditHistory | null }>());
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const [groups, setGroups] = useState<ChorusGroup[]>([]);
  const [chorusState, setChorusState] = useState<ChorusState>("idle");
  const [dragOver, setDragOver] = useState(false);

  const [pending, setPending] = useState<Track | null>(null);
  const [presetId, setPresetId] = useState<PresetId>("mp3");
  const [extracting, setExtracting] = useState(false);
  const otherHistory = useRef<typeof historyRef.current | null>(null);
  const [fullPreset, setFullPreset] = useState<PresetId>("mp3");
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);
  const switching = useRef(false);
  const stopSource = useRef<(() => void) | null>(null);
  const stopPreview = useRef<(() => void) | null>(null);
  const loadSeqRef = useRef(0);
  const activeSeq = useRef(0);
  const userTouchedRef = useRef(false);

  const syncHistoryFlags = useCallback(() => {
    const h = historyRef.current;
    setCanUndo(h.index > 0);
    setCanRedo(h.index >= 0 && h.index < h.stack.length - 1);
  }, []);

  const stepGroup = useRef<symbol | undefined>(undefined);
  const pushHistory = useCallback((sel: Selection, group?: symbol) => {
    const h = historyRef.current;
    const cur = h.stack[h.index];
    if (cur && Math.abs(cur.start - sel.start) < 0.005 && Math.abs(cur.end - sel.end) < 0.005) return;
    if (group && group === stepGroup.current && h.index > 0) h.index--;
    stepGroup.current = group;
    h.stack = h.stack.slice(0, h.index + 1);
    const previous = h.stack[h.index];
    if (!previous || previous.start !== sel.start || previous.end !== sel.end) h.stack.push(sel);
    else stepGroup.current = undefined;
    if (h.stack.length > 80) h.stack.shift();
    h.index = h.stack.length - 1;
    syncHistoryFlags();
  }, [syncHistoryFlags]);

  const restoreHistory = useCallback((history: EditHistory | null | undefined, initial: Selection) => {
    stepGroup.current = undefined;
    const h = history ?? { stack: [initial], index: 0 };
    historyRef.current = h;
    setSelection(h.stack[h.index]);
    syncHistoryFlags();
  }, [syncHistoryFlags]);

  const commitSelection = useCallback((raw: EditSelection, group?: symbol | false) => {
    const commit = group !== false;
    const dur = durationRef.current;
    if (!(dur > 0)) return;
    userTouchedRef.current = true;
    // Only round the pointer position and store history on release.
    const sel: EditSelection = clampSelection(raw.start, raw.end, dur, commit);
    if (raw.beforeCut) sel.beforeCut = raw.beforeCut;
    setSelection(sel);
    if (commit) pushHistory(sel, group);
  }, [pushHistory]);

  const moveHistory = useCallback((delta: -1 | 1) => {
    const h = historyRef.current;
    const next = h.index + delta;
    if (!h.stack[next]) return;
    stepGroup.current = undefined;
    h.index = next;
    userTouchedRef.current = true;
    setSelection(h.stack[next]);
    syncHistoryFlags();
  }, [syncHistoryFlags]);

  const failLoad = useCallback((seq: number, name: string, message: string) => {
    if (seq !== loadSeqRef.current) return;
    switching.current = false;
    setPending(null);
    setLoadingName("");
    setLoadError({ name, message });
  }, []);

  const loadPath = useCallback(
    async (path: string, audioTrack?: number) => {
      if (exportingRef.current) return;
      const seq = ++loadSeqRef.current;
      switching.current = true;
      stopSource.current?.();
      stopPreview.current?.();
      const name = path.split(/[\\/]/).pop() || path;
      setPending(null);
      setLoadError(null);
      setLoadingName(name);
      try {
        const info = await openMedia(path, audioTrack);
        if (seq !== loadSeqRef.current) return;
        const preview = await readPreview(info, () => seq === loadSeqRef.current);
        if (seq !== loadSeqRef.current) return;
        // Keep the previous editor mounted until the new waveform really decodes.
        setPending({ info, ...preview, key: seq, trackSwitch: audioTrack !== undefined });
      } catch (error) {
        failLoad(seq, name, errText(error));
      }
    },
    [failLoad],
  );

  const pickFile = useCallback(async () => {
    try {
      const picked = await pickMediaFile();
      if (picked) void loadPath(picked);
    } catch (error) {
      setLoadError({ name: "", message: errText(error) });
    }
  }, [loadPath]);

  const handleReady = useCallback(
    (next: Track, dur: number) => {
      if (next.key !== loadSeqRef.current || !switching.current) return;
      switching.current = false;
      activeSeq.current = next.key;
      resetChorus();
      setTrack(next);
      void retainPreview(next.info.wavPath).catch(() => undefined);
      setPending(null);
      setLoadingName("");
      setLoadError(null);
      setPresetId("mp3");
      setFullPreset("mp3");
      setGroups([]);
      setChorusState("idle");
      durationRef.current = dur;
      userTouchedRef.current = false;
      // Only swap histories after a successful track change. Never retain audio buffers.
      const edits = trackEdits.current;
      const changingTrack = next.trackSwitch && track?.info.path === next.info.path && next.info.hasVideo;
      if (changingTrack) {
        edits.set(track.info.wavPath, {
          clip: extracting ? otherHistory.current : historyRef.current,
          extract: extracting ? historyRef.current : otherHistory.current,
        });
      } else {
        edits.clear();
        setExtracting(next.info.hasVideo);
      }
      const saved = edits.get(next.info.wavPath);
      const active = extracting ? saved?.extract : saved?.clip;
      otherHistory.current = (extracting ? saved?.clip : saved?.extract) ?? null;
      restoreHistory(active, clampSelection(0, dur, dur));
    },
    [track, extracting, restoreHistory],
  );

  const handleDecoded = useCallback((buffer: AudioBuffer, lyrics: string, video: boolean) => {
    // Avoid starting an expensive full-song search on a long movie.
    if (video && buffer.duration > 900) return;
    const seq = activeSeq.current;
    const duration = buffer.duration;
    const channels = audioChannels(buffer);
    setChorusState("analyzing");
    analyzeChorus(channels, buffer.sampleRate, lyrics)
      .then((list) => {
        if (seq !== activeSeq.current) return;
        const valid = list.map(group => ({
          ...group,
          items: group.items.map(c => ({ ...c, ...clampSelection(c.start, c.end, duration) }))
            .filter(c => c.end - c.start >= MIN_CLIP_SEC - 1e-9),
        })).filter(g => g.items.length);
        setGroups(valid);
        setChorusState(valid.length ? "done" : "none");
        const editing = isEditing(document.activeElement as HTMLElement | null);
        // Video opens on the full track. Its first manual selection is never replaced.
        if (!video && valid.length && !userTouchedRef.current && !editing && !switching.current && !exportingRef.current) {
          const best = valid[0].items[0];
          setSelection(best);
          pushHistory(best);
        }
      })
      .catch(() => {
        if (seq === activeSeq.current) setChorusState("failed");
      });
  }, [pushHistory]);

  const handleRunning = (busy: boolean) => {
    exportingRef.current = busy;
    if (busy) userTouchedRef.current = true;
    setExporting(busy);
  };

  useEffect(() => {
    void getStartupFile()
      .then((p) => {
        if (p) void loadPath(p);
      })
      .catch(() => undefined);
  }, [loadPath]);

  useEffect(() => disposeListener(onFileDrop(path => void loadPath(path), setDragOver)), [loadPath]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (exportingRef.current || switching.current) return;
      if (isEditing(e.target as HTMLElement | null)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "o") {
        e.preventDefault();
        void pickFile();
      } else if (mod && key === "z") {
        e.preventDefault();
        moveHistory(e.shiftKey ? 1 : -1);
      } else if (mod && key === "y") {
        e.preventDefault();
        moveHistory(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickFile, moveHistory]);

  const hasWork = track !== null;
  const activePreset = extracting ? fullPreset : presetId;
  const output = selection ? outputRange(selection, activePreset) : null;
  const locked = exporting || !!loadingName;
  const stages = [track, pending].filter((t): t is Track => t !== null);

  return (
    <div className="app">
      <TopBar
        info={hasWork ? track.info : null}
        extracting={extracting}
        onMode={next => {
          if (next === extracting || locked || !selection) return;
          stopSource.current?.();
          stopPreview.current?.();
          const restore = otherHistory.current;
          otherHistory.current = historyRef.current;
          const initial = next ? clampSelection(0, durationRef.current, durationRef.current) : groups[0]?.items[0] ?? selection;
          restoreHistory(restore, initial);
          setExtracting(next);
        }}
        onTrack={index => { if (track && !locked) void loadPath(track.info.path, index); }}
        canUndo={!locked && canUndo}
        canRedo={!locked && canRedo}
        onPick={locked ? undefined : () => void pickFile()}
        onUndo={() => moveHistory(-1)}
        onRedo={() => moveHistory(1)}
      />
      {hasWork && loadingName && <div className="load-notice" role="status"><span>正在载入 {loadingName}</span></div>}
      {hasWork && loadError && (
        <div className="load-notice" role="alert">
          <span title={loadError.name}>{loadError.message} · 当前编辑已保留</span>
          <button type="button" className="link-btn" onClick={() => setLoadError(null)}>关闭</button>
        </div>
      )}
      <main className={`work${hasWork ? "" : " single"}`}>
        {!track && !loadingName && !loadError && <EmptyState onPick={() => void pickFile()} />}
        {!track && loadingName && (
          <div className="center-state">
            <p className="state-file">{loadingName}</p>
            <span className="load-bar" aria-hidden="true">
              <i />
            </span>
          </div>
        )}
        {!track && !loadingName && loadError && (
          <div className="center-state">
            {loadError.name && <p className="state-file">{loadError.name}</p>}
            <p className="state-msg">{loadError.message}</p>
            <button type="button" className="btn-ink" onClick={() => void pickFile()}>
              选择文件
            </button>
          </div>
        )}
        {stages.map(item => (
          <Stage
            key={item.key}
            blob={item.blob}
            peaks={item.peaks}
            pending={item === pending}
            locked={locked}
            stopSource={stopSource}
            stopPreview={stopPreview}
            output={item === track ? output : null}
            extracting={item === track && extracting}
            selection={item === track ? selection : null}
            groups={item === track ? groups : []}
            chorusState={chorusState}
            onReady={dur => handleReady(item, dur)}
            onDecoded={buffer => { if (activeSeq.current === item.key) handleDecoded(buffer, item.info.lyrics ?? "", item.info.hasVideo); }}
            onSelectionLive={sel => commitSelection(sel, false)}
            onSelectionCommit={commitSelection}
            onError={message => failLoad(item.key, item.info.name, message)}
          />
        ))}
        {track && selection && output && (
          <ExportPanel
            key={track.key}
            output={output}
            info={track.info}
            extracting={extracting}
            selection={selection}
            presetId={activePreset}
            setPresetId={extracting ? setFullPreset : setPresetId}
            switching={!!loadingName}
            onRunning={handleRunning}
            stopSource={stopSource}
            stopPreview={stopPreview}
          />
        )}
      </main>
      {dragOver && (
        <div className="drop-veil" aria-hidden="true">
          <div className="drop-frame" />
          <div className="drop-label">
            <RingMark size={22} />
            <span>{exporting ? "导出完成后可换文件" : "松手载入"}</span>
          </div>
        </div>
      )}
    </div>
  );
}
