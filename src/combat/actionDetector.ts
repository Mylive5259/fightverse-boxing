import { Matrix4, Vector3 } from 'three';
import type { BoxerRig } from '../character/boxerRig';
import type { ActionType, PoseTarget, PunchType, Side } from '../core/types';

/**
 * ตรวจจับ "ท่า" จากการเคลื่อนไหวจริงของตัวละคร (ซึ่งขยับตามผู้เล่นอยู่แล้ว)
 * ใช้สำหรับ Training Mode, ค่าสแตมินา และแสดงผล — ไม่ได้ใช้เล่นแอนิเมชันใด ๆ
 * ความเสียหายจริงมาจากการชนของนวมกับเป้าในระบบต่อสู้ (combatSystem)
 */
export interface ActionEvent {
  type: ActionType;
  side?: Side;
  t: number; // ms
  startT: number; // ms
  speed: number; // m/s (ความเร็วสูงสุดของนวม)
  reach: number; // ระยะยืดแขนสูงสุด (m)
}

interface Stroke {
  startT: number;
  start: Vector3;
  peak: Vector3;
  peakDist: number;
  peakSpeed: number;
  bendAtPeak: number;
  slowFrames: number;
}

export interface DetectorConfig {
  startSpeed: number;
  endSpeed: number;
  minTravel: number;
  slipThreshold: number; // หน่วยความกว้างไหล่
  duckThreshold: number;
}

export const DEFAULT_DETECTOR: DetectorConfig = {
  startSpeed: 1.9,
  endSpeed: 0.7,
  minTravel: 0.22,
  slipThreshold: 0.33,
  duckThreshold: 0.33,
};

const SHOULDER_M = 0.38;

export class ActionDetector {
  cfg: DetectorConfig = { ...DEFAULT_DETECTOR };
  private strokes: Record<Side, Stroke | null> = { L: null, R: null };
  private prevLocal: Record<Side, Vector3 | null> = { L: null, R: null };
  private def = { guard: false, slipL: false, slipR: false, duck: false };
  private guardSince = 0;
  private lastStrokeT = -1e9;
  /** ค่าสถานะต่อเนื่อง (ใช้ในระบบต่อสู้/การลุกจาก knockdown) */
  state = { guard: false, guardHeldMs: 0, slip: 0, duck: 0 };
  private inv = new Matrix4();

  constructor(
    private rig: BoxerRig,
    private lead: Side = 'L',
  ) {}

  update(pose: PoseTarget, tMs: number, dt: number): ActionEvent[] {
    const events: ActionEvent[] = [];
    if (dt <= 0) return events;
    this.inv.copy(this.rig.root.matrixWorld).invert();
    const headL = this.rig.headPos().applyMatrix4(this.inv);

    for (const s of ['L', 'R'] as Side[]) {
      const g = this.rig.glovePos(s).applyMatrix4(this.inv);
      const sh = this.rig.shoulderPos(s).applyMatrix4(this.inv);
      const prev = this.prevLocal[s];
      this.prevLocal[s] = g.clone();
      if (!prev) continue;
      const vel = g.clone().sub(prev).divideScalar(dt);
      const speed = vel.length();
      const out = g.clone().sub(sh);
      const dist = out.length();
      const outward = vel.dot(out.clone().normalize());
      const bend = pose.arms[s].upper.angleTo(pose.arms[s].fore);
      let st = this.strokes[s];
      if (!st) {
        if (speed > this.cfg.startSpeed && outward > 0.4) {
          this.strokes[s] = { startT: tMs - dt * 1000, start: prev.clone(), peak: g.clone(), peakDist: dist, peakSpeed: speed, bendAtPeak: bend, slowFrames: 0 };
        }
        continue;
      }
      st.peakSpeed = Math.max(st.peakSpeed, speed);
      if (dist >= st.peakDist - 0.005) {
        st.peakDist = dist;
        st.peak.copy(g);
        st.bendAtPeak = bend;
      }
      const retracting = dist < st.peakDist - 0.06;
      st.slowFrames = speed < this.cfg.endSpeed ? st.slowFrames + 1 : 0;
      if (retracting || st.slowFrames >= 2 || tMs - st.startT > 700) {
        const ev = this.classify(s, st, tMs);
        if (ev) events.push(ev);
        this.strokes[s] = null;
      }
    }

    // ---- การป้องกัน ----
    const guardPoint = headL.clone().add(new Vector3(0, -0.04, 0.12));
    const near = (s: Side) => this.rig.glovePos(s).applyMatrix4(this.inv).distanceTo(guardPoint) < 0.22;
    const guard = near('L') && near('R');
    const slip = pose.torsoOffset.x / SHOULDER_M;
    const duck = -pose.torsoOffset.y / SHOULDER_M;
    this.state.slip = slip;
    this.state.duck = duck;
    if (guard && !this.state.guard) this.guardSince = tMs;
    this.state.guard = guard;
    this.state.guardHeldMs = guard ? tMs - this.guardSince : 0;

    const edge = (key: 'guard' | 'slipL' | 'slipR' | 'duck', on: boolean, off: boolean, type: ActionType) => {
      if (!this.def[key] && on) {
        this.def[key] = true;
        events.push({ type, t: tMs, startT: tMs, speed: 0, reach: 0 });
      } else if (this.def[key] && off) this.def[key] = false;
    };
    // ระหว่างออกหมัด ศีรษะขยับตามการบิดตัว -> ไม่นับเป็น slip/duck
    if (this.strokes.L || this.strokes.R) this.lastStrokeT = tMs;
    const punching = tMs - this.lastStrokeT < 300;
    const th = punching ? Infinity : this.cfg.slipThreshold;
    edge('slipL', slip > th, slip < th * 0.6, 'slipL');
    edge('slipR', slip < -th, slip > -th * 0.6, 'slipR');
    edge('duck', !punching && duck > this.cfg.duckThreshold, duck < this.cfg.duckThreshold * 0.6, 'duck');
    // การ์ดต้องค้างไว้อย่างน้อย 250ms ถึงนับเป็นท่า (กันนับตอนหมัดผ่านหน้า)
    edge('guard', guard && this.state.guardHeldMs > 250, !guard, 'guard');
    return events;
  }

  private classify(s: Side, st: Stroke, tMs: number): ActionEvent | null {
    const d = st.peak.clone().sub(st.start);
    if (d.length() < this.cfg.minTravel) return null;
    const inward = s === 'L' ? -d.x : d.x;
    const up = d.y;
    const fwd = d.z;
    let type: PunchType | null = null;
    if (up > 0.1 && up >= 0.8 * Math.max(fwd, inward)) type = s === 'L' ? 'upperL' : 'upperR';
    else if (st.bendAtPeak > 0.75 && inward > 0.08 && inward > 0.45 * fwd) type = s === 'L' ? 'hookL' : 'hookR';
    else if (fwd > 0.12) type = s === this.lead ? 'jab' : 'cross';
    if (!type) return null;
    return { type, side: s, t: tMs, startT: st.startT, speed: st.peakSpeed, reach: st.peakDist };
  }
}

export const isPunch = (t: ActionType): t is PunchType => ['jab', 'cross', 'hookL', 'hookR', 'upperL', 'upperR'].includes(t);
