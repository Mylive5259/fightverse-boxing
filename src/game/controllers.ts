import { Euler, Matrix4, Vector3 } from 'three';
import { DIM, type BoxerRig } from '../character/boxerRig';
import { clamp, lerp } from '../core/math';
import { makeRestPose, type PoseTarget, type PunchType, type Side, type TrackingFrame } from '../core/types';
import { solveArmIK } from '../retarget/armIK';
import type { BodySolver } from '../tracking/bodySolver';
import type { TrackingSource } from '../tracking/tracker';

/**
 * ตัวควบคุมนักมวย — แยกแหล่งที่มาของท่าทางออกจากตัวละคร
 * ผู้เล่นในเครื่อง (กล้อง), AI, และผู้เล่นออนไลน์ (RemoteController ใน net/) ใช้ interface เดียวกัน
 */
export interface FighterController {
  readonly kind: 'local' | 'ai' | 'remote';
  /** คืนท่าเป้าหมายของเฟรมนี้ */
  update(dt: number, tMs: number): PoseTarget;
}

/** ผู้เล่นจริง: ท่าทางมาจากกล้องโดยตรงทุกเฟรม (Live Motion Retargeting) */
export class LocalTrackingController implements FighterController {
  readonly kind = 'local' as const;
  private pose: PoseTarget = makeRestPose();
  private lastFrame: TrackingFrame | null = null;
  /** เฟรมกล้องล่าสุดที่ถูกนำไปใช้กับตัวละคร (ใช้คำนวณ latency) */
  appliedFrame: TrackingFrame | null = null;
  lostMs = 0;
  framesSolved = 0;
  framesLost = 0;

  constructor(
    private source: TrackingSource,
    readonly solver: BodySolver,
  ) {}

  update(dt: number): PoseTarget {
    const f = this.source.latest();
    if (f && f !== this.lastFrame) {
      this.lastFrame = f;
      const p = this.solver.solve(f);
      if (p) {
        this.pose = p;
        this.appliedFrame = f;
        this.lostMs = 0;
        this.framesSolved++;
      } else {
        this.framesLost++;
      }
    }
    if (!f || !f.world) this.lostMs += dt * 1000;
    return this.pose;
  }
}

export type AIDifficulty = 'easy' | 'normal' | 'hard';

const AI_PARAMS: Record<AIDifficulty, { attackGap: [number, number]; windup: number; reactChance: number; strikeTime: number; dmg: number }> = {
  easy: { attackGap: [1.6, 3.0], windup: 0.42, reactChance: 0.15, strikeTime: 0.24, dmg: 0.6 },
  normal: { attackGap: [1.4, 2.6], windup: 0.3, reactChance: 0.35, strikeTime: 0.19, dmg: 0.7 },
  hard: { attackGap: [0.6, 1.5], windup: 0.22, reactChance: 0.55, strikeTime: 0.16, dmg: 1.0 },
};

interface Attack {
  type: PunchType;
  side: Side;
  phase: 'windup' | 'strike' | 'retract';
  t: number;
  target: Vector3; // root-local (ล็อกตำแหน่งตอนเริ่ม strike — ถ้าผู้เล่นหลบ หมัดจะพลาด)
  zone: 'head' | 'body';
}

/**
 * คู่ต่อสู้ AI — สร้างท่าแบบ procedural ด้วย IK แบบเรียลไทม์ (เล็งไปที่ศีรษะ/ลำตัวจริงของผู้เล่น)
 * ไม่ได้ใช้ไฟล์แอนิเมชันสำเร็จรูป
 */
export class AIController implements FighterController {
  readonly kind = 'ai' as const;
  private pose: PoseTarget = makeRestPose();
  private attack: Attack | null = null;
  private nextAttack = 1.5;
  private time = 0;
  private defend = { t: 0, kind: 'none' as 'none' | 'guard' | 'slipL' | 'slipR' | 'duck' };
  private inv = new Matrix4();
  readonly lead: Side;
  /** โหมดฝึก: ไม่โจมตีเอง รอสั่งให้ปล่อยหมัด */
  passive = false;
  enabled = true;
  params: (typeof AI_PARAMS)['normal'];
  onAttackStart: ((a: { type: PunchType; side: Side }) => void) | null = null;

  constructor(
    private self: BoxerRig,
    private opponent: BoxerRig,
    difficulty: AIDifficulty = 'normal',
  ) {
    this.lead = self.stance === 'orthodox' ? 'L' : 'R';
    this.params = AI_PARAMS[difficulty];
  }

  setDifficulty(d: AIDifficulty) {
    this.params = AI_PARAMS[d];
  }

  /** สั่งให้ปล่อยหมัด (ใช้ใน Training Mode เพื่อฝึกป้องกัน) */
  throwPunch(type: PunchType, zone: 'head' | 'body' = 'head', windupScale = 1.4) {
    if (this.attack) return;
    const side: Side = type === 'jab' ? this.lead : type === 'cross' ? (this.lead === 'L' ? 'R' : 'L') : type.endsWith('L') ? 'L' : 'R';
    this.attack = { type, side, phase: 'windup', t: -this.params.windup * (windupScale - 1), target: new Vector3(), zone };
    this.onAttackStart?.({ type, side });
  }

  get attacking() {
    return this.attack;
  }

  private local(p: Vector3) {
    return p.applyMatrix4(this.inv);
  }

  update(dt: number): PoseTarget {
    this.time += dt;
    this.inv.copy(this.self.root.matrixWorld).invert();
    const p = this.pose;
    const t = this.time;
    // ท่ายืนการ์ดพื้นฐาน + โยกตัวเล็กน้อย
    const bob = Math.sin(t * 2.1) * 0.02;
    const weave = Math.sin(t * 1.3) * 0.04;
    const leadYaw = this.lead === 'L' ? -0.4 : 0.4;
    let offX = weave;
    let offY = bob - 0.03;
    let yaw = leadYaw;
    let pitch = 0.08;

    // ---- ป้องกัน: ตอบสนองต่อหมัดผู้เล่นที่พุ่งเข้ามา ----
    if (this.enabled && this.defend.t <= 0 && !this.attack) {
      const head = this.self.headPos();
      for (const s of ['L', 'R'] as Side[]) {
        const g = this.opponent.glovePos(s);
        const v = this.opponent.gloveVel[s];
        const to = head.clone().sub(g);
        if (to.length() < 0.55 && v.dot(to.normalize()) > 2.0) {
          if (Math.random() < this.params.reactChance) {
            const r = Math.random();
            this.defend.kind = r < 0.5 ? 'guard' : r < 0.7 ? 'slipL' : r < 0.9 ? 'slipR' : 'duck';
            this.defend.t = 0.45;
          } else this.defend.t = 0.25; // ไม่ทัน: ล็อกไว้ไม่ให้ตอบสนองซ้ำทุกเฟรม
          break;
        }
      }
    }
    if (this.defend.t > 0) {
      this.defend.t -= dt;
      const k = Math.sin(clamp(this.defend.t / 0.45, 0, 1) * Math.PI);
      if (this.defend.kind === 'slipL') offX += 0.2 * k;
      if (this.defend.kind === 'slipR') offX -= 0.2 * k;
      if (this.defend.kind === 'duck') {
        offY -= 0.18 * k;
        pitch += 0.3 * k;
      }
      if (this.defend.t <= 0) this.defend.kind = 'none';
    }

    // ---- โจมตี ----
    if (this.enabled && !this.passive && !this.attack && this.defend.kind === 'none') {
      this.nextAttack -= dt;
      if (this.nextAttack <= 0) {
        const r = Math.random();
        const type: PunchType = r < 0.35 ? 'jab' : r < 0.6 ? 'cross' : r < 0.75 ? 'hookL' : r < 0.88 ? 'hookR' : r < 0.94 ? 'upperL' : 'upperR';
        this.throwPunch(type, Math.random() < 0.25 ? 'body' : 'head', 1);
        const [a, b] = this.params.attackGap;
        this.nextAttack = lerp(a, b, Math.random());
      }
    }

    // ---- ทิศลำตัว ----
    const atk = this.attack;
    if (atk) {
      atk.t += dt;
      const rotSign = atk.side === 'L' ? -1 : 1; // หมัดซ้าย: ไหล่ซ้ายพุ่งไปข้างหน้า (yaw -) หมัดขวากลับกัน
      if (atk.phase === 'windup') {
        const k = clamp(atk.t / this.params.windup, 0, 1);
        yaw += rotSign * -0.15 * k; // ง้าง
        if (atk.t >= this.params.windup) {
          atk.phase = 'strike';
          atk.t = 0;
          const target = atk.zone === 'head' ? this.opponent.headPos() : this.opponent.bodyPos();
          atk.target = this.local(target);
        }
      } else if (atk.phase === 'strike') {
        const k = clamp(atk.t / this.params.strikeTime, 0, 1);
        const twist = atk.side === this.lead ? 0.35 : 0.65; // หมัดหลังบิดลำตัวมากกว่า
        yaw += rotSign * lerp(-0.15, twist, k);
        pitch += 0.28 * k; // ทิ้งน้ำหนักไปข้างหน้า
        if (atk.type.startsWith('upper')) offY -= 0.05 * (1 - k);
        if (atk.t >= this.params.strikeTime) {
          atk.phase = 'retract';
          atk.t = 0;
        }
      } else {
        const k = clamp(atk.t / 0.25, 0, 1);
        yaw += rotSign * lerp(atk.side === this.lead ? 0.35 : 0.65, 0, k);
        pitch += 0.28 * (1 - k);
        if (atk.t >= 0.25) this.attack = null;
      }
    }
    p.chest.setFromEuler(new Euler(pitch, yaw, 0, 'YXZ'));
    p.head.setFromEuler(new Euler(0, yaw * 0.3, 0, 'YXZ'));
    // ทิ้งน้ำหนักเข้าหาคู่ต่อสู้ตอนต่อย (ไม่ขยับเท้า)
    let lunge = 0;
    if (atk) {
      const kk = atk.phase === 'windup' ? 0 : atk.phase === 'strike' ? clamp(atk.t / this.params.strikeTime, 0, 1) : 1 - clamp(atk.t / 0.25, 0, 1);
      lunge = 0.2 * kk;
    }
    p.torsoOffset.set(offX, offY, lunge);
    p.confidence = 1;

    // ---- แขน (IK) ----
    // ตำแหน่งไหล่โดยประมาณใน root space จากท่าของอก
    const chestQ = p.chest;
    const chestPos = new Vector3(offX * 0.6, DIM.hipH + 0.1 + DIM.spine + offY * 0.8, lunge * 0.6 + lunge * 1.2 * 0.23);
    for (const s of ['L', 'R'] as Side[]) {
      const sx = s === 'L' ? 1 : -1;
      const sh = chestPos.clone().add(new Vector3(sx * DIM.shoulderX, DIM.shoulderY, 0).applyQuaternion(chestQ));
      const headY = chestPos.y + 0.39; // ศูนย์กลางศีรษะ
      const isLead = s === this.lead;
      // การ์ด: นวมแนบแก้ม (ข้างหน้าเยื้องสูง), defense guard = บีบแน่นขึ้น
      const tight = this.defend.kind === 'guard' ? 1 : 0;
      const guard = new Vector3(sx * lerp(0.11, 0.065, tight), headY - 0.08, isLead ? lerp(0.24, 0.16, tight) : lerp(0.16, 0.14, tight));
      guard.x += offX;
      let target = guard;
      let pole = new Vector3(sx * 0.6, -1, -0.2);
      if (atk && atk.side === s) {
        const reach = atk.target.clone();
        const k =
          atk.phase === 'windup'
            ? 0
            : atk.phase === 'strike'
              ? easeOut(clamp(atk.t / this.params.strikeTime, 0, 1))
              : 1 - easeIn(clamp(atk.t / 0.25, 0, 1));
        const wind = guard.clone().add(new Vector3(sx * 0.03, -0.02, -0.06 * clamp(atk.t / this.params.windup, 0, 1)));
        // เลยเป้าเล็กน้อย (follow-through)
        const toT = reach.clone().sub(sh).normalize();
        const end = reach.clone().addScaledVector(toT, 0.06);
        if (atk.type.startsWith('hook')) {
          // ฮุก: วิ่งเป็นวงโค้งจากด้านข้าง ศอกงอ ~90°
          const side = new Vector3(sx * 0.28, 0.02, -0.05);
          const mid = end.clone().add(side.multiplyScalar(1 - k));
          target = atk.phase === 'windup' ? wind : wind.clone().lerp(mid, k);
          pole = new Vector3(sx * 0.4, 0.6, -0.4);
        } else if (atk.type.startsWith('upper')) {
          const low = end.clone().add(new Vector3(0, -0.28 * (1 - k), -0.08 * (1 - k)));
          target = atk.phase === 'windup' ? wind.clone().add(new Vector3(0, -0.1, 0)) : wind.clone().lerp(low, k);
          pole = new Vector3(sx * 0.3, -1, 0.3);
        } else {
          target = atk.phase === 'windup' ? wind : wind.clone().lerp(end, k);
        }
      }
      solveArmIK(sh, target, pole, DIM.upper, DIM.fore + DIM.handToGlove, p.arms[s]);
    }
    return p;
  }
}

const easeOut = (x: number) => 1 - (1 - x) * (1 - x);
const easeIn = (x: number) => x * x;
