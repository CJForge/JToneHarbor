import { RingMark } from "./Icons";

export function EmptyState({ onPick }: { onPick: () => void }) {
  return (
    <div className="empty">
      <RingMark size={40} />
      <p className="empty-title">把歌曲或视频拖进来</p>
      <button type="button" className="btn-ink" onClick={onPick}>
        选择文件
      </button>
      <p className="empty-formats">MP3 · WAV · FLAC · M4A · OGG · MP4 · MKV · MOV</p>
    </div>
  );
}
