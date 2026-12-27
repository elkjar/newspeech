// Messages between the app and the export worker.

export interface ExportRequest {
  project: string; // .seq text of the open song, unsaved changes included
  dir: string;
  sampleRate: number;
  ghost: boolean;
  kits: unknown; // the library scan, as list_sample_kits returns it
  midiPorts: string[];
  localStorage: Record<string, string>; // settings and instrument edits
  maxWaitSecs: number; // see the LFO note in exportWorker.ts
}

export interface ExportRecording {
  job: string; // for render_song (src-tauri/src/render.rs)
  midi: { name: string; bytes: number[] }[];
  missing: string[]; // voices whose samples aren't in the library
  bars: number;
}

export type WorkerReply =
  | { kind: 'progress'; pct: number }
  | { kind: 'done'; recording: ExportRecording }
  | { kind: 'error'; reason: string };
