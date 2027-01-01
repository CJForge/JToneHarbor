export interface MediaInfo {
  path: string;
  name: string;
  wavPath: string;
  pcmOffset: number | null;
  lyrics?: string | null;
  durationSec: number;
  sampleRate: number;
  channels: number;
  codec: string;
  bitrateKbps: number | null;
  container: string;
  hasVideo: boolean;
  audioTracks: string[];
  track: number;
  sizeBytes: number;
}

export interface Selection {
  start: number;
  end: number;
}

export interface EditSelection extends Selection {
  beforeCut?: Selection;
}

export interface ExportRequest {
  id: string;
  wavPath: string;
  nameBase: string;
  outputDir: string;
  startSec: number;
  endSec: number;
  preset: string;
  bitrateKbps: number | null;
  channels: number;
  fadeInSec: number;
  fadeOutSec: number;
  gainDb: number;
  whole?: boolean;
  source?: { path: string; track: number };
}

export interface ExportResult {
  outputPath: string;
  fileName: string;
  durationSec: number;
}

export interface ExportProgress {
  id: string;
  fraction: number;
}
