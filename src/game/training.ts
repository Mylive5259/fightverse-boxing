import { ACTION_LABEL_TH, type ActionType, type PunchType } from '../core/types';
import type { ActionEvent } from '../combat/actionDetector';
import type { HitEvent } from '../combat/combatSystem';
import type { AIController } from './controllers';

/**
 * Training Mode: สุ่มคำสั่ง (ต่อย/ป้องกัน) แล้ววัดว่าระบบตรวจจับท่าของผู้เล่นได้ถูกต้องแค่ไหน
 * ผู้เล่นทำตามคำสั่ง = ข้อมูลอ้างอิง (ground truth) -> ได้ค่า Tracking/Recognition Accuracy จริงจากผู้เล่นจริง
 */
export interface DrillResult {
  prompt: ActionType;
  detected: ActionType | null;
  correct: boolean;
  reactionMs: number | null;
  speed: number | null;
  /** สำหรับท่าป้องกัน: โดนหมัดหรือไม่ */
  gotHit: boolean;
}

const PUNCHES: ActionType[] = ['jab', 'cross', 'hookL', 'hookR', 'upperL', 'upperR'];
const DEFENSES: ActionType[] = ['guard', 'slipL', 'slipR', 'duck'];

/** หมัดที่ AI ปล่อยเพื่อให้ฝึกหลบ */
const DEF_ATTACK: Record<string, { type: PunchType; zone: 'head' | 'body' }> = {
  guard: { type: 'cross', zone: 'head' },
  slipL: { type: 'jab', zone: 'head' },
  slipR: { type: 'cross', zone: 'head' },
  duck: { type: 'hookL', zone: 'head' },
};

export class TrainingSession {
  results: DrillResult[] = [];
  current: { prompt: ActionType; t0: number; window: number; detected: ActionEvent | null; hit: boolean } | null = null;
  private queue: ActionType[] = [];
  private gap = 0;
  onPrompt: ((p: ActionType | null, label: string) => void) | null = null;
  onResult: ((r: DrillResult) => void) | null = null;
  done = false;

  constructor(
    private ai: AIController,
    reps = 3,
    mode: 'all' | 'punch' | 'defense' = 'all',
    readonly windowMs = 2200,
  ) {
    const pool = mode === 'punch' ? PUNCHES : mode === 'defense' ? DEFENSES : [...PUNCHES, ...DEFENSES];
    for (let i = 0; i < reps; i++) this.queue.push(...pool);
    // สุ่มลำดับ
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    ai.passive = true;
    this.gap = 2.0;
  }

  get total() {
    return this.results.length + this.queue.length + (this.current ? 1 : 0);
  }

  update(dt: number, tMs: number, events: ActionEvent[]) {
    if (this.done) return;
    if (!this.current) {
      this.gap -= dt;
      if (this.gap <= 0) {
        const p = this.queue.shift();
        if (!p) {
          this.done = true;
          this.onPrompt?.(null, 'จบการฝึก');
          return;
        }
        this.current = { prompt: p, t0: tMs, window: this.windowMs, detected: null, hit: false };
        this.onPrompt?.(p, ACTION_LABEL_TH[p]);
        const atk = DEF_ATTACK[p];
        if (atk) this.ai.throwPunch(atk.type, atk.zone, 2.2);
      }
      return;
    }
    const c = this.current;
    // นับเฉพาะท่าแรกที่ตรวจพบ (ยกเว้นการ์ด ซึ่งผู้เล่นมักยกค้างไว้อยู่แล้ว)
    for (const e of events) {
      if (c.detected) break;
      if (e.type === 'guard' && c.prompt !== 'guard') continue;
      c.detected = e;
    }
    const elapsed = tMs - c.t0;
    const isDefense = DEFENSES.includes(c.prompt);
    // ท่าป้องกัน: รอจนหมัด AI จบก่อนตัดสิน
    const finished = isDefense ? elapsed > c.window && !this.ai.attacking : c.detected !== null || elapsed > c.window;
    if (!finished) return;
    let detectedType = c.detected?.type ?? null;
    // การ์ด: ถ้ายกการ์ดค้างอยู่ก่อนแล้ว ก็นับว่าทำถูก
    if (c.prompt === 'guard' && !detectedType && this.guardHeld) detectedType = 'guard';
    const correct = detectedType === c.prompt && !(isDefense && c.hit);
    const r: DrillResult = {
      prompt: c.prompt,
      detected: detectedType,
      correct,
      reactionMs: c.detected ? c.detected.startT - c.t0 : null,
      speed: c.detected && c.detected.speed > 0 ? c.detected.speed : null,
      gotHit: c.hit,
    };
    this.results.push(r);
    this.onResult?.(r);
    this.current = null;
    this.gap = 1.2;
  }

  /** ตั้งจากภายนอกทุกเฟรม */
  guardHeld = false;

  handleHit(h: HitEvent, playerIsDefender: boolean) {
    if (this.current && playerIsDefender && !h.blocked) this.current.hit = true;
  }

  summary() {
    const by: Record<string, { n: number; ok: number; react: number[]; speed: number[]; confused: Record<string, number> }> = {};
    for (const r of this.results) {
      const b = (by[r.prompt] ??= { n: 0, ok: 0, react: [], speed: [], confused: {} });
      b.n++;
      if (r.correct) b.ok++;
      else b.confused[r.detected ?? (r.gotHit ? 'โดนหมัด' : 'ไม่ตรวจพบ')] = (b.confused[r.detected ?? (r.gotHit ? 'โดนหมัด' : 'ไม่ตรวจพบ')] ?? 0) + 1;
      if (r.reactionMs !== null) b.react.push(r.reactionMs);
      if (r.speed !== null) b.speed.push(r.speed);
    }
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    const rows = Object.entries(by).map(([k, b]) => ({
      action: k as ActionType,
      label: ACTION_LABEL_TH[k as ActionType],
      n: b.n,
      accuracy: b.ok / b.n,
      reactionMs: avg(b.react),
      speed: avg(b.speed),
      confused: b.confused,
    }));
    const ok = this.results.filter((r) => r.correct).length;
    return { overall: this.results.length ? ok / this.results.length : 0, n: this.results.length, rows };
  }
}
