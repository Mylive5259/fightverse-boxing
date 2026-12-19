import { Vector3 } from 'three';
import { clamp } from '../core/math';
import type { ArmTarget } from '../core/types';

/**
 * Two-bone IK สำหรับแขน (ใช้กับ AI และการทดสอบ): ให้ตำแหน่งไหล่ เป้านวม และทิศศอก
 * คืนทิศต้นแขน/ปลายแขน/แกนพับ ในรูปแบบเดียวกับข้อมูลที่ได้จากกล้อง
 */
export function solveArmIK(shoulder: Vector3, target: Vector3, pole: Vector3, L1: number, L2: number, out: ArmTarget): ArmTarget {
  const to = target.clone().sub(shoulder);
  const d = clamp(to.length(), Math.abs(L1 - L2) + 1e-3, L1 + L2 - 1e-4);
  const dir = to.normalize();
  const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
  const A = Math.acos(cosA);
  let p = pole.clone().addScaledVector(dir, -pole.dot(dir));
  if (p.lengthSq() < 1e-8) p = new Vector3(0, -1, 0).addScaledVector(dir, -dir.y);
  p.normalize();
  const upper = dir.clone().multiplyScalar(Math.cos(A)).addScaledVector(p, Math.sin(A)).normalize();
  const elbow = shoulder.clone().addScaledVector(upper, L1);
  const wrist = shoulder.clone().addScaledVector(dir, d);
  const fore = wrist.sub(elbow).normalize();
  const axis = new Vector3().crossVectors(upper, fore);
  out.upper.copy(upper);
  out.fore.copy(fore);
  if (axis.lengthSq() > 1e-6) out.bendAxis.copy(axis.normalize());
  else out.bendAxis.copy(new Vector3().crossVectors(upper, p).normalize().negate());
  out.hand = null;
  return out;
}
