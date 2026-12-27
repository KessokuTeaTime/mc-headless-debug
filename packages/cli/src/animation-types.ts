export type TimedSample = {
  atMs: number;
  frame: number;
  tick: number;
  screenshot: string;
  /** Key tapped after this frame, before advancing virtual time. */
  key?: number | undefined;
};
export type TimedCapture = { adapter: string; samples: TimedSample[]; manifest: string };
export type Region = { x: number; y: number; width: number; height: number };
