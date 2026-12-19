import { Vector3 } from 'three';
import { BoxerRig, DIM } from '../src/character/boxerRig';
import { POSE, makeRestPose, type P3, type PoseTarget, type Side, type TrackingFrame } from '../src/core/types';
import { solveArmIK } from '../src/retarget/armIK';

export const look = { skin: 0xffffff, shorts: 0xff0000, gloves: 0xff0000, trim: 0xffffff, shoes: 0x000000 };

/** แปลงพิกัดตัวละคร -> world landmark ของ MediaPipe (ผกผันของ mpToChar) */
export const charToMp = (v: Vector3, vis = 0.99): P3 => ({ x: v.x, y: -v.y, z: -v.z, v: vis });
/** ฉายภาพแบบง่ายลงภาพกล้อง (0..1) */
export const charToImg = (v: Vector3, vis = 0.99): P3 => ({ x: 0.5 + v.x * 0.5, y: 0.5 - (v.y - 0.3) * 0.5, z: 0, v: vis });

/** สร้าง TrackingFrame สังเคราะห์จากตำแหน่งข้อต่อในพิกัดตัวละคร */
export function synthFrame(joints: Partial<Record<number, Vector3>>, t: number, headShift = new Vector3()): TrackingFrame {
  const base: Record<number, Vector3> = {
    [POSE.NOSE]: new Vector3(0, 0.68, 0.1),
    [POSE.L_EAR]: new Vector3(0.07, 0.68, 0.0),
    [POSE.R_EAR]: new Vector3(-0.07, 0.68, 0.0),
    [POSE.L_SHOULDER]: new Vector3(0.19, 0.45, 0),
    [POSE.R_SHOULDER]: new Vector3(-0.19, 0.45, 0),
    [POSE.L_ELBOW]: new Vector3(0.22, 0.17, 0.05),
    [POSE.R_ELBOW]: new Vector3(-0.22, 0.17, 0.05),
    [POSE.L_WRIST]: new Vector3(0.2, 0.0, 0.2),
    [POSE.R_WRIST]: new Vector3(-0.2, 0.0, 0.2),
    [POSE.L_HIP]: new Vector3(0.1, 0, 0),
    [POSE.R_HIP]: new Vector3(-0.1, 0, 0),
  };
  const all = { ...base, ...joints };
  const world: P3[] = [];
  const image: P3[] = [];
  for (let i = 0; i < 33; i++) {
    const p = all[i] ?? new Vector3(0, 0, 0);
    world.push(charToMp(p, all[i] ? 0.99 : 0.1));
    const pi = p.clone();
    if (i === POSE.NOSE || i === POSE.L_EAR || i === POSE.R_EAR) pi.add(headShift);
    image.push(charToImg(pi, all[i] ? 0.99 : 0.1));
  }
  return { frameTime: t, doneTime: t + 20, poseMs: 20, handMs: 0, world, image, hands: [], videoWidth: 640, videoHeight: 480 };
}

/** จำลองการต่อยโดยวางเป้านวมตามเส้นทาง แล้วให้ rig ขยับตาม (dt = 1/60) */
export function drivePunch(
  rig: BoxerRig,
  pose: PoseTarget,
  side: Side,
  path: (k: number) => Vector3,
  durationS: number,
  onFrame: (tMs: number, dt: number) => void,
  t0 = 0,
  pole = new Vector3(side === 'L' ? 0.6 : -0.6, -1, -0.2),
) {
  const dt = 1 / 60;
  const n = Math.round(durationS / dt);
  for (let i = 0; i <= n; i++) {
    const sh = rig.shoulderPos(side).sub(rig.root.position);
    solveArmIK(sh, path(i / n), pole, DIM.upper, DIM.fore + DIM.handToGlove, pose.arms[side]);
    rig.apply(pose, dt);
    onFrame(t0 + i * dt * 1000, dt);
  }
  return t0 + n * dt * 1000;
}

export function guardPose(rig: BoxerRig): PoseTarget {
  const p = makeRestPose();
  for (const s of ['L', 'R'] as Side[]) {
    const sx = s === 'L' ? 1 : -1;
    rig.apply(p, 0);
    const sh = rig.shoulderPos(s).sub(rig.root.position);
    solveArmIK(sh, new Vector3(sx * 0.12, 1.5, 0.2), new Vector3(sx * 0.6, -1, -0.2), DIM.upper, DIM.fore + DIM.handToGlove, p.arms[s]);
  }
  rig.apply(p, 0);
  return p;
}
