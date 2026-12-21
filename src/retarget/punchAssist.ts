import { Matrix4, Quaternion, Vector3 } from 'three';
import { DIM, type BoxerRig } from '../character/boxerRig';
import { clamp, lerp } from '../core/math';
import type { PoseTarget, Side } from '../core/types';
import { solveArmIK } from './armIK';

/**
 * AI Punch Assist — เติมหมัดให้สุดแขน
 *
 * ปัญหา: กล้องตัวเดียววัดระยะที่กำปั้นพุ่งเข้าหากล้องได้น้อยกว่าจริงมาก ทำให้หมัดตรง/ฮุกดูไม่สุดแขน
 * วิธี: จับ "จังหวะเริ่มต่อย" จากการเคลื่อนไหวจริงของผู้เล่น -> อนุมานชนิดหมัดจากทิศการเคลื่อนที่ช่วงแรก
 *       -> สร้างวิถีหมัดที่สมจริง (หมัดตรง/ฮุก/อัปเปอร์คัต) พร้อมบิดลำตัว แล้วผสมกับท่าที่ติดตามได้
 *
 * สิ่งที่ยังมาจากผู้เล่นทั้งหมด: มือข้างไหน, จังหวะเริ่ม, ความเร็ว, การค้าง, การดึงกลับ, การ์ด/slip/duck
 * สิ่งที่ AI เติม: ระยะไปข้างหน้า (ความลึก), รูปวิถีหมัด, การบิดลำตัว, การเล็งไปที่คู่ต่อสู้
 * ไม่ใช่แอนิเมชันสำเร็จรูป — วิถีคำนวณใหม่ทุกเฟรมด้วย IK จากตำแหน่งจริงของผู้เล่นและคู่ต่อสู้
 */
export type AssistKind = 'straight' | 'hook' | 'upper';
type Phase = 'idle' | 'extend' | 'hold' | 'retract';

interface ArmState {
  phase: Phase;
  kind: AssistKind;
  k: number; // ความคืบหน้าของหมัด 0..1
  t: number;
  start: Vector3;
  prevTrack: Vector3 | null;
  peakDist: number;
  restDist: number;
  extT: number;
  aimZone: 'head' | 'body';
  vel: Vector3;
  armed: boolean;
  hist: { p: Vector3; dt: number }[];
}

export interface AssistTargets {
  head: Vector3; // world
  body: Vector3; // world
}

export interface AssistInfo {
  side: Side;
  kind: AssistKind;
  phase: Phase;
  k: number;
}

const L1 = DIM.upper;
const L2 = DIM.fore + DIM.handToGlove;
const REACH = L1 + L2;
const easeOut = (x: number) => 1 - (1 - x) * (1 - x);
const smooth = (x: number) => x * x * (3 - 2 * x);

export class PunchAssist {
  /** 0 = ปิด (ติดตามล้วน), 1 = เติมเต็มที่ */
  strength = 0.8;
  /** เล็งไปที่คู่ต่อสู้ (ช่วยให้หมัดเข้าเป้า) */
  aim = true;
  readonly info: Record<Side, AssistInfo> = {
    L: { side: 'L', kind: 'straight', phase: 'idle', k: 0 },
    R: { side: 'R', kind: 'straight', phase: 'idle', k: 0 },
  };
  private st: Record<Side, ArmState> = { L: this.fresh(), R: this.fresh() };
  private inv = new Matrix4();
  private lastFrameTime: number | null = null;
  readonly lead: Side;

  constructor(
    private rig: BoxerRig,
    private targets: () => AssistTargets | null,
  ) {
    this.lead = rig.stance === 'orthodox' ? 'L' : 'R';
  }

  private fresh(): ArmState {
    return { phase: 'idle', kind: 'straight', k: 0, t: 0, start: new Vector3(), prevTrack: null, peakDist: 0, restDist: 0.3, extT: 0.18, aimZone: 'head', vel: new Vector3(), armed: false, hist: [] };
  }

  /** ปรับท่า (แก้ไข pose ที่ส่งเข้ามา — ควรส่งสำเนา) */
  apply(pose: PoseTarget, dt: number, frameTime: number | null = null): PoseTarget {
    if (this.strength <= 0 || dt <= 0) {
      for (const s of ['L', 'R'] as Side[]) this.info[s].phase = 'idle';
      return pose;
    }
    this.inv.copy(this.rig.root.matrixWorld).invert();
    const tg = this.targets();
    const head = tg ? tg.head.clone().applyMatrix4(this.inv) : null;
    const body = tg ? tg.body.clone().applyMatrix4(this.inv) : null;
    let yawDelta = 0;
    let lungeZ = 0;

    const newFrame = frameTime === null || frameTime !== this.lastFrameTime;
    const fdt = frameTime === null || this.lastFrameTime === null ? dt : clamp((frameTime - this.lastFrameTime) / 1000, 0.015, 0.25);
    if (newFrame) this.lastFrameTime = frameTime;

    for (const s of ['L', 'R'] as Side[]) {
      const st = this.st[s];
      const sx = s === 'L' ? 1 : -1;
      const arm = pose.arms[s];
      const sh = this.rig.shoulderPos(s).applyMatrix4(this.inv);
      // ตำแหน่งนวมตามที่ติดตามได้ (ใช้สัดส่วนแขนของตัวละคร)
      const track = sh.clone().addScaledVector(arm.upper, L1).addScaledVector(arm.fore, L2);
      const rel = track.clone().sub(sh);
      const dist = rel.length();
      // ความเร็วคำนวณเฉพาะตอนมีเฟรมกล้องใหม่ โดยใช้เวลาระหว่างเฟรมกล้องจริง
      // (เดิมคำนวณทุกเฟรมเรนเดอร์ ทำให้ความเร็วกระโดดผิด ๆ แล้วตัวละครออกหมัดเองทั้งที่ผู้เล่นไม่ได้ต่อย)
      if (newFrame) {
        // เฉลี่ยความเร็ว 2 ช่วงเฟรมกล้อง: สัญญาณสั่นแบบสุ่มหักล้างกัน แต่หมัดจริงเคลื่อนไปทางเดียวต่อเนื่อง
        st.hist.push({ p: track.clone(), dt: fdt });
        if (st.hist.length > 3) st.hist.shift();
        if (st.hist.length >= 3) {
          const span = st.hist[1].dt + st.hist[2].dt;
          st.vel = track.clone().sub(st.hist[0].p).divideScalar(span);
        } else st.vel = st.prevTrack ? track.clone().sub(st.prevTrack).divideScalar(fdt) : new Vector3();
        st.prevTrack = track.clone();
      }
      const vel = st.vel;
      const speed = vel.length();
      const outward = dist > 1e-4 ? vel.dot(rel) / dist : 0;

      switch (st.phase) {
        case 'idle': {
          if (!newFrame) break;
          // เรียนรู้ระยะพักของแขน (ท่าการ์ดของผู้เล่นคนนี้)
          if (speed < 0.6) st.restDist = lerp(st.restDist, dist, 1 - Math.exp(-fdt * 2));
          // เริ่มต่อย: ต้องเร็วจริงต่อเนื่อง 2 เฟรมกล้อง (กันสัญญาณสั่น) หรือเร็วมากใน 1 เฟรม
          const fastOut = speed > 1.2 && outward > 0.6;
          const fastUp = speed > 1.4 && vel.y > 1.0;
          const strong = (speed > 2.0 && outward > 1.3) || (speed > 2.3 && vel.y > 1.6);
          const trigger = strong || ((fastOut || fastUp) && st.armed);
          st.armed = fastOut || fastUp;
          if (trigger) {
            st.armed = false;
            st.phase = 'extend';
            st.t = 0;
            st.k = 0;
            st.start.copy(track.clone().addScaledVector(vel, -fdt));
            st.peakDist = dist;
            st.kind = classify(s, vel, arm.upper, arm.fore, track, sh);
            // หมัดเร็ว = ใช้เวลาเหยียดสั้น (ตามความเร็วจริงของผู้เล่น)
            st.extT = clamp(0.3 - speed * 0.03, 0.1, 0.26);
            st.aimZone = body && track.y < sh.y - 0.14 && st.kind !== 'upper' ? 'body' : 'head';
          }
          break;
        }
        case 'extend': {
          st.t += dt;
          st.peakDist = Math.max(st.peakDist, dist);
          // ช่วงแรก (~120ms) ยังเปลี่ยนชนิดหมัดได้ เมื่อเห็นการเคลื่อนที่มากขึ้น
          if (newFrame && st.t < 0.12) {
            const d = track.clone().sub(st.start);
            if (d.length() > 0.05) st.kind = classify(s, d.divideScalar(Math.max(st.t, fdt)), arm.upper, arm.fore, track, sh);
          }
          const pushing = outward > 0.2 || speed > 0.8;
          st.k = Math.min(1, st.k + (dt / st.extT) * (pushing ? 1 : 0.4));
          if (dist < st.peakDist - 0.07 && st.k > 0.35) st.phase = 'retract';
          else if (st.k >= 1) {
            st.phase = 'hold';
            st.t = 0;
          }
          break;
        }
        case 'hold':
          st.t += dt;
          st.peakDist = Math.max(st.peakDist, dist);
          // ดึงกลับเมื่อผู้เล่นดึงกลับจริง หรือแขนกลับมาใกล้ระยะการ์ด หรือค้างนานเกิน
          if (dist < st.peakDist - 0.06 || dist < st.restDist + 0.05 || (st.t > 0.25 && outward < -0.5) || st.t > 0.8) st.phase = 'retract';
          break;
        case 'retract':
          st.k = Math.max(0, st.k - dt / 0.16);
          if (st.k <= 0) {
            st.phase = 'idle';
            st.peakDist = 0;
          }
          break;
      }
      this.info[s].kind = st.kind;
      this.info[s].phase = st.phase;
      this.info[s].k = st.k;
      if (st.phase === 'idle') continue;

      // ---------- วิถีหมัดในอุดมคติ ----------
      const aimP = this.aim && head ? (st.aimZone === 'body' && body ? body : head) : sh.clone().add(new Vector3(-sx * 0.15, 0.12, REACH));
      const e = easeOut(st.k);
      let ideal: Vector3;
      let pole: Vector3;
      if (st.kind === 'straight') {
        const dir = aimP.clone().sub(sh).normalize();
        const end = sh.clone().addScaledVector(dir, REACH * 0.99);
        ideal = st.start.clone().lerp(end, e);
        pole = new Vector3(sx * 0.5, -1, -0.3);
      } else if (st.kind === 'hook') {
        // วงโค้งแนวนอนรอบไหล่ ศอกยกระดับไหล่ งอ ~90°
        const r = 0.44;
        const a0 = Math.atan2(sx * (st.start.x - sh.x), Math.max(st.start.z - sh.z, 0.02));
        const toAim = aimP.clone().sub(sh);
        const a1 = Math.atan2(sx * toAim.x, Math.max(toAim.z, 0.05)) - 0.35; // เลยกึ่งกลางเล็กน้อย
        const ang = lerp(Math.max(a0, 0.9), a1, e);
        const y = lerp(st.start.y, aimP.y - 0.02, smooth(Math.min(1, st.k * 1.4)));
        const rad = lerp(Math.min(st.start.clone().sub(sh).length(), r), r, Math.min(1, st.k * 2));
        ideal = new Vector3(sh.x + sx * Math.sin(ang) * rad, y, sh.z + Math.cos(ang) * rad);
        pole = new Vector3(sx * 0.4, 0.7, -0.5);
      } else {
        const chin = aimP.clone().add(new Vector3(0, -0.07, 0));
        const dir = chin.clone().sub(sh);
        const end = sh.clone().addScaledVector(dir.normalize(), Math.min(REACH * 0.9, dir.length() + 0.05));
        const low = st.start.clone().add(new Vector3(0, -0.1, 0.08));
        // เส้นโค้ง Bezier: ลงต่ำเล็กน้อยแล้วพุ่งขึ้น
        const a = st.start.clone().lerp(low, e);
        const b = low.clone().lerp(end, e);
        ideal = a.lerp(b, e);
        pole = new Vector3(sx * 0.3, -1, 0.25);
      }
      // ผสม: ช่วงดึงกลับค่อยๆ คืนการควบคุมให้การติดตามล้วน
      const w = this.strength * (st.phase === 'retract' ? smooth(st.k) : 1);
      const g = track.clone().lerp(ideal, w);
      const trackedElbowDir = arm.upper.clone();
      solveArmIK(sh, g, pole.lerp(trackedElbowDir, 1 - w).normalize(), L1, L2, arm);
      if (w > 0.5) arm.hand = null; // กำปั้นตามแนวปลายแขน

      // ---------- บิดลำตัวตามหมัด ----------
      const isLead = s === this.lead;
      const twist =
        st.kind === 'straight' ? (isLead ? 0.15 : 0.5) : st.kind === 'hook' ? 0.45 : 0.25;
      // มือซ้ายออกหมัด -> ไหล่ซ้ายไปหน้า (yaw -) / มือขวา -> yaw +
      const sign = st.kind === 'hook' ? (s === 'L' ? 1 : -1) : s === 'L' ? -1 : 1;
      yawDelta += sign * twist * e * w;
      // หมัดตรง: ทิ้งน้ำหนักไปข้างหน้าเล็กน้อยให้หมัดถึงเป้าด้วยแขนเกือบเหยียด
      if (st.kind === 'straight') lungeZ = Math.max(lungeZ, 0.1 * e * w);
    }
    if (lungeZ > 0) pose.torsoOffset.z = Math.max(pose.torsoOffset.z, lungeZ);
    if (yawDelta !== 0) {
      const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), clamp(yawDelta, -0.6, 0.6));
      pose.chest.premultiply(q);
    }
    return pose;
  }
}

/** อนุมานชนิดหมัดจากทิศการเคลื่อนที่ช่วงแรก (ความเร็วใน root space: +X = ซ้ายของผู้เล่น, +Z = หน้า) */
export function classify(side: Side, v: Vector3, upper: Vector3, fore: Vector3, track: Vector3, sh: Vector3): AssistKind {
  const inward = side === 'L' ? -v.x : v.x;
  const outwardSide = -inward;
  const up = v.y;
  const fwd = v.z * 2; // ชดเชยความลึกที่กล้องประเมินต่ำ
  const elbowHigh = upper.y > -0.45;
  const bend = upper.angleTo(fore);
  if (up > 0.9 * Math.max(Math.abs(inward), fwd, 0.4) && track.y < sh.y + 0.28) return 'upper';
  if ((inward > 0.7 * Math.max(fwd, 0.4) || outwardSide > 0.8) && (elbowHigh || bend > 0.9)) return 'hook';
  return 'straight';
}
