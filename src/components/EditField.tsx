import { useEffect, useRef, useState } from "react";
import { formatClock, parseClock, round1 } from "../lib/format";

interface EditFieldProps {
  label: string;
  value: number;
  min: number;
  max: number;
  disabled: boolean;
  mark?: "I" | "O";
  onCommit: (value: number, group?: symbol) => void;
}

export function EditField({ label, value, min, max, disabled, mark, onCommit }: EditFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const discard = useRef(false);
  const steps = useRef<{ group?: symbol; at: number }>({ at: -Infinity });
  const format = mark ? formatClock : String;

  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(""), 2500);
    return () => window.clearTimeout(id);
  }, [notice]);

  const commit = (n: number, group?: symbol) => {
    const next = round1(Math.min(max, Math.max(min, n)));
    if (next !== value) onCommit(next, group);
    if (!group && round1(n) !== next) setNotice(`已调整为 ${format(next)}${mark ? "" : " 秒"}`);
  };
  const finish = () => {
    if (!discard.current && draft != null && !disabled) {
      const raw = draft.trim().replace(",", ".");
      const validDecimal = /^-?(?:\d+\.?\d*|\.\d+)$/.test(raw);
      const n = mark ? parseClock(raw) : (validDecimal ? Number(raw) : null);
      if (n == null || !Number.isFinite(n)) setNotice(mark ? "时间无效，已还原" : "数值无效，已还原");
      else commit(n);
    }
    discard.current = false;
    setDraft(null);
  };

  return (
    <label className={mark ? "param timeparam" : "param"}>
      <span className="param-label">{label}</span>
      <span className="param-control">
        <input className="mono-input" value={draft ?? format(value)}
          onChange={e => { steps.current.at = -Infinity; setDraft(e.target.value); }}
          onFocus={e => { setNotice(""); steps.current.at = -Infinity; e.currentTarget.select(); }}
          onBlur={finish}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" || e.key === "Escape") {
              discard.current = e.key === "Escape";
              e.currentTarget.blur();
            } else if (mark && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              e.preventDefault();
              const step = (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 1 : 0.1);
              const now = performance.now();
              if (now - steps.current.at > 600) steps.current.group = Symbol();
              steps.current.at = now;
              commit((parseClock(e.currentTarget.value) ?? value) + step, steps.current.group);
              setDraft(null);
            }
          }}
          disabled={disabled} aria-label={label}
          title={mark ? `播放时按 ${mark} 标记${label}；↑↓ 微调 0.1 秒（Shift 为 1 秒）` : `${label} ${min}–${max} 秒`}
          inputMode="decimal" spellCheck={false} autoComplete="off" />
        {!mark && <span className="suffix">s</span>}
        {notice && <span className="field-feedback" role="status">{notice}</span>}
      </span>
    </label>
  );
}
