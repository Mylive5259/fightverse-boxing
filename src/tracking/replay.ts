import type { TrackingFrame } from '../core/types';
import type { TrackingSource } from './tracker';

/**
 * บันทึกผลการติดตามจริงเป็น JSON — ใช้เก็บข้อมูลจาก iPhone/Android แล้วนำมาเล่นซ้ำเพื่อดีบัก/วัดผล
 */
export class TrackingRecorder {
  private frames: TrackingFrame[] = [];
  private t0 = 0;
  recording = false;
  get startedAt() {
    return this.t0;
  }
  start() {
    this.frames = [];
    this.t0 = performance.now();
    this.recording = true;
  }
  push(f: TrackingFrame) {
    if (!this.recording) return;
    const r = (n: number) => Math.round(n * 10000) / 10000;
    const pts = (a: TrackingFrame['world']) => a?.map((p) => ({ x: r(p.x), y: r(p.y), z: r(p.z), v: r(p.v ?? 1) })) ?? null;
    this.frames.push({
      ...f,
      frameTime: f.frameTime - this.t0,
      doneTime: f.doneTime - this.t0,
      world: pts(f.world),
      image: pts(f.image),
      hands: f.hands.map((h) => ({ ...h, world: pts(h.world)!, image: pts(h.image)! })),
    });
  }
  stop(meta: Record<string, unknown>): string {
    this.recording = false;
    return JSON.stringify({ format: 'fightverse-tracking-v1', meta, frames: this.frames });
  }
  get count() {
    return this.frames.length;
  }
}

export interface Recording {
  format: string;
  meta: Record<string, unknown>;
  frames: TrackingFrame[];
}

/** เล่นข้อมูลที่บันทึกไว้ซ้ำตามเวลาจริง (เหมือนมาจากกล้อง) */
export class ReplaySource implements TrackingSource {
  readonly kind = 'replay' as const;
  onFrame: ((f: TrackingFrame) => void) | null = null;
  private idx = 0;
  private start = 0;
  private last: TrackingFrame | null = null;
  private timer = 0;
  constructor(
    private rec: Recording,
    private loop = true,
  ) {}
  run() {
    this.start = performance.now();
    const tick = () => {
      const t = performance.now() - this.start;
      while (this.idx < this.rec.frames.length && this.rec.frames[this.idx].frameTime <= t) {
        const src = this.rec.frames[this.idx++];
        const now = performance.now();
        const f = { ...src, frameTime: now - (src.doneTime - src.frameTime), doneTime: now };
        this.last = f;
        this.onFrame?.(f);
      }
      if (this.idx >= this.rec.frames.length && this.loop) {
        this.idx = 0;
        this.start = performance.now();
      }
      this.timer = requestAnimationFrame(tick);
    };
    this.timer = requestAnimationFrame(tick);
  }
  latest() {
    return this.last;
  }
  stop() {
    cancelAnimationFrame(this.timer);
  }
}
