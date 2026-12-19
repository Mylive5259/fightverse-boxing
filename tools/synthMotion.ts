import { Euler, Vector3 } from 'three';
import { DIM, type BoxerRig } from '../src/character/boxerRig';
import { clamp, lerp } from '../src/core/math';
import { makeRestPose, type ActionType, type PoseTarget, type Side } from '../src/core/types';
import { solveArmIK } from '../src/retarget/armIK';

/**
 * ท่าทางสคริปต์ (ground truth) สำหรับสร้างวิดีโอทดสอบสังเคราะห์
 * ใช้วัดความแม่นยำของ pipeline: วิดีโอ -> MediaPipe -> BodySolver -> ตัวละคร เทียบกับท่าจริงที่รู้ค่า
 */
export interface Segment {
  label: ActionType | 'calib-neutral' | 'calib-tpose' | 'rest';
  start: number;
  dur: number;
}

export const FPS = 30;

export function makeTimeline(): Segment[] {
  const seq: Segment['label'][] = [];
  const order: ActionType[] = ['jab', 'cross', 'hookL', 'hookR', 'upperL', 'upperR', 'slipL', 'slipR', 'duck'];
  for (let r = 0; r < 3; r++) for (const a of order) seq.push(a, 'rest');
  const segs: Segment[] = [
    { label: 'calib-neutral', start: 0, dur: 2.5 },
    { label: 'calib-tpose', start: 2.5, dur: 2.5 },
    { label: 'rest', start: 5, dur: 1.0 },
  ];
  let t = 6;
  for (const l of seq) {
    const dur = l === 'rest' ? 0.7 : l.startsWith('slip') || l === 'duck' ? 1.0 : 0.6;
    segs.push({ label: l, start: t, dur });
    t += dur;
  }
  return segs;
}

export function timelineDuration(tl: Segment[]) {
  const l = tl[tl.length - 1];
  return l.start + l.dur;
}

export function segmentAt(tl: Segment[], t: number) {
  return tl.find((s) => t >= s.start && t < s.start + s.dur) ?? tl[tl.length - 1];
}

const ease = (k: number) => 1 - (1 - k) * (1 - k);
/** 0..1..0 : ต่อยออก 40% แรก ค้าง 10% ดึงกลับ 50% */
const strikeCurve = (k: number) => (k < 0.4 ? ease(k / 0.4) : k < 0.5 ? 1 : 1 - ease((k - 0.5) / 0.5));

/** คืนท่าเป้าหมาย (ground truth) ณ เวลา t สำหรับ rig ที่ root อยู่ที่จุดกำเนิดหันหน้า +Z */
export function poseAt(rig: BoxerRig, tl: Segment[], t: number, out: PoseTarget = makeRestPose()): { pose: PoseTarget; label: Segment['label'] } {
  const seg = segmentAt(tl, t);
  const k = clamp((t - seg.start) / seg.dur, 0, 1);
  const p = out;
  let yaw = -0.3;
  p.torsoOffset.set(0, 0, 0);
  const sway = Math.sin(t * 1.7) * 0.01;
  p.torsoOffset.x += sway;
  if (seg.label === 'slipL' || seg.label === 'slipR' || seg.label === 'duck') {
    const m = Math.sin(k * Math.PI);
    if (seg.label === 'slipL') p.torsoOffset.x += 0.2 * m;
    if (seg.label === 'slipR') p.torsoOffset.x -= 0.2 * m;
    if (seg.label === 'duck') p.torsoOffset.y -= 0.22 * m;
  }
  if (seg.label === 'cross') yaw = lerp(-0.3, 0.3, strikeCurve(k));
  if (seg.label === 'jab') yaw = lerp(-0.3, -0.45, strikeCurve(k));
  if (seg.label === 'hookL') yaw = lerp(-0.3, 0.25, strikeCurve(k));
  if (seg.label === 'hookR') yaw = lerp(-0.3, -0.7, strikeCurve(k));
  if (seg.label === 'calib-tpose') yaw = 0;
  p.chest.setFromEuler(new Euler(0.05 + Math.max(0, -p.torsoOffset.y) * 1.2, yaw, 0, 'YXZ'));
  p.head.setFromEuler(new Euler(0, yaw * 0.3, 0, 'YXZ'));
  p.confidence = 1;
  // อัปเดตตำแหน่งไหล่ตามท่าอก
  rig.apply(p, 0);
  for (const s of ['L', 'R'] as Side[]) {
    const sx = s === 'L' ? 1 : -1;
    const sh = rig.shoulderPos(s);
    const headY = rig.headPos().y;
    const guard = new Vector3(sx * 0.11 + p.torsoOffset.x, headY - 0.1, s === 'L' ? 0.24 : 0.17);
    let target = guard;
    let pole = new Vector3(sx * 0.3, -1, -0.5); // ศอกลงต่ำและหุบเข้าหาลำตัวแบบการ์ดจริง
    const sc = strikeCurve(k);
    if (seg.label === 'calib-tpose') {
      target = sh.clone().add(new Vector3(sx * (DIM.upper + DIM.fore + DIM.handToGlove - 0.005), 0, 0));
      pole = new Vector3(0, 0, -1);
    } else if ((seg.label === 'jab' && s === 'L') || (seg.label === 'cross' && s === 'R')) {
      target = guard.clone().lerp(new Vector3(sx * 0.02, headY - 0.05, 0.62), sc);
    } else if ((seg.label === 'hookL' && s === 'L') || (seg.label === 'hookR' && s === 'R')) {
      const th = (60 - 85 * sc) * (Math.PI / 180);
      const arc = new Vector3(sh.x + sx * 0.42 * Math.sin(th), headY - 0.12, sh.z + 0.42 * Math.cos(th));
      target = k < 0.15 ? guard.clone().lerp(arc, k / 0.15) : arc;
      pole = new Vector3(sx * 0.6, 0.2, -0.4);
    } else if ((seg.label === 'upperL' && s === 'L') || (seg.label === 'upperR' && s === 'R')) {
      const low = new Vector3(sx * 0.12, headY - 0.42, 0.25);
      const high = new Vector3(sx * 0.04, headY - 0.02, 0.36);
      target = k < 0.2 ? guard.clone().lerp(low, k / 0.2) : low.clone().lerp(high, strikeCurve((k - 0.2) / 0.8));
      pole = new Vector3(sx * 0.3, -1, 0.3);
    }
    solveArmIK(sh, target, pole, DIM.upper, DIM.fore + DIM.handToGlove, p.arms[s]);
  }
  return { pose: p, label: seg.label };
}
