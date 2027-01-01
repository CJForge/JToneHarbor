import { findChorusGroups } from "./chorus";

type WorkerScope = {
  onmessage: ((ev: MessageEvent<{ id: number; sampleRate: number; mono: Float32Array; lyrics: string; spectrum?: Float64Array }>) => void) | null;
  postMessage: (msg: unknown) => void;
};

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (ev) => {
  const { id, sampleRate, mono } = ev.data;
  try {
    scope.postMessage({ id, candidates: findChorusGroups([mono], sampleRate, ev.data.lyrics, ev.data.spectrum) });
  } catch {
    scope.postMessage({ id, candidates: [], failed: true });
  }
};
