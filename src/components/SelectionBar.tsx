import { formatClock, MIN_CLIP_SEC, seconds1 } from "../lib/format";
import type { Selection } from "../lib/types";
import { EditField } from "./EditField";

interface SelectionBarProps {
  selection: Selection;
  duration: number;
  cutoff?: number;
  locked: boolean;
  onCommit: (sel: Selection, group?: symbol) => void;
}

export function SelectionBar({ selection, duration, cutoff, locked, onCommit }: SelectionBarProps) {
  const { start, end } = selection;
  return (
    <div className="time-grid" role="group" aria-label="选段时间">
      <EditField label="起点" mark="I" value={start} min={0} max={Math.max(0, end - MIN_CLIP_SEC)} disabled={locked}
        onCommit={(value, group) => onCommit({ start: value, end }, group)} />
      <EditField label="终点" mark="O" value={end} min={Math.min(duration, start + MIN_CLIP_SEC)} max={duration} disabled={locked}
        onCommit={(value, group) => onCommit({ start, end: value }, group)} />
      <span className="length">选段 {seconds1(end - start)} 秒</span>
      {cutoff != null && <span className="seg-pill limited">成品止于 {formatClock(cutoff)}</span>}
    </div>
  );
}
