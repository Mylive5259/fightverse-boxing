import { Matrix4, Quaternion, Vector3 } from 'three';
import type { P3 } from './types';

/**
 * แปลงพิกัด world landmark ของ MediaPipe (x ขวาของภาพ, y ลง, z ยิ่งน้อยยิ่งใกล้กล้อง)
 * เป็นพิกัดตัวละคร (หันหน้า +Z ไปหาคู่ต่อสู้, ขึ้น +Y, ซ้ายของตัวละคร = +X)
 *
 * ผู้เล่นหันหน้าเข้ากล้อง -> "ทิศเข้าหากล้อง" ของผู้เล่น = ทิศ "เข้าหาคู่ต่อสู้" ของตัวละคร
 * ภาพจากกล้องหน้าไม่ได้กลับซ้ายขวา: ซ้ายของผู้เล่นอยู่ฝั่งขวาของภาพ (x มาก) => +X ของตัวละคร = ซ้ายตัวละคร
 */
export function mpToChar(p: P3, out = new Vector3()): Vector3 {
  return out.set(p.x, -p.y, -p.z);
}

export function sub(a: P3, b: P3, out = new Vector3()): Vector3 {
  return out.set(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function mid(a: P3, b: P3): P3 {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2, v: Math.min(a.v ?? 1, b.v ?? 1) };
}

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smoothstep = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

const _m1 = new Matrix4();
const _m2 = new Matrix4();
const _x = new Vector3();
const _y = new Vector3();
const _z = new Vector3();

/**
 * สร้าง quaternion จากแกนหลัก (primary) และแกนรอง (secondary) ตั้งฉากกันเป็นฐาน
 * คืนค่า rotation ที่หมุน (restPrimary, restSecondary) ไปเป็น (primary, secondary)
 */
export function quatFromBasisPair(
  restPrimary: Vector3,
  restSecondary: Vector3,
  primary: Vector3,
  secondary: Vector3,
  out = new Quaternion(),
): Quaternion {
  basisMatrix(restPrimary, restSecondary, _m1);
  basisMatrix(primary, secondary, _m2);
  // R * M1 = M2  =>  R = M2 * M1^T
  _m1.transpose();
  _m2.multiply(_m1);
  return out.setFromRotationMatrix(_m2);
}

function basisMatrix(primary: Vector3, secondary: Vector3, m: Matrix4): Matrix4 {
  _x.copy(primary).normalize();
  _y.copy(secondary).addScaledVector(_x, -secondary.dot(_x));
  if (_y.lengthSq() < 1e-10) {
    // secondary ขนานกับ primary: เลือกแกนใดก็ได้ที่ตั้งฉาก
    _y.set(Math.abs(_x.y) < 0.9 ? 0 : 1, Math.abs(_x.y) < 0.9 ? 1 : 0, 0);
    _y.addScaledVector(_x, -_y.dot(_x));
  }
  _y.normalize();
  _z.crossVectors(_x, _y);
  return m.makeBasis(_x, _y, _z);
}

/** แบ่ง quaternion เป็น swing/twist แล้วจำกัดมุม twist รอบแกน */
export function clampTwist(q: Quaternion, axis: Vector3, maxAngle: number, out = new Quaternion()): Quaternion {
  const proj = axis.x * q.x + axis.y * q.y + axis.z * q.z;
  const twist = new Quaternion(axis.x * proj, axis.y * proj, axis.z * proj, q.w);
  if (twist.lengthSq() < 1e-12) return out.copy(q);
  twist.normalize();
  const angle = 2 * Math.acos(clamp(twist.w, -1, 1));
  const signed = angle > Math.PI ? angle - 2 * Math.PI : angle;
  if (Math.abs(signed) <= maxAngle) return out.copy(q);
  const swing = q.clone().multiply(twist.clone().invert());
  const limited = new Quaternion().setFromAxisAngle(
    new Vector3(twist.x, twist.y, twist.z).normalize(),
    Math.sign(signed) * maxAngle,
  );
  return out.copy(swing.multiply(limited));
}

/** หมุนเวกเตอร์ทิศ dir ให้มุมกับ ref ไม่เกิน maxAngle */
export function limitAngle(dir: Vector3, ref: Vector3, maxAngle: number): Vector3 {
  const ang = dir.angleTo(ref);
  if (ang <= maxAngle || ang < 1e-6) return dir;
  const axis = new Vector3().crossVectors(ref, dir);
  if (axis.lengthSq() < 1e-10) return dir;
  axis.normalize();
  return dir.copy(ref).normalize().applyAxisAngle(axis, maxAngle);
}
