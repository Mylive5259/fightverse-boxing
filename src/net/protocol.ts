import { Quaternion, Vector3 } from 'three';
import { makeRestPose, type PoseTarget, type Side } from '../core/types';

/**
 * โปรโตคอลสำหรับ Online 1v1 (ยังไม่เปิดใช้ — วางโครงไว้แล้ว)
 *
 * แนวคิด: ส่ง "ท่าที่ retarget แล้ว" (PoseTarget) ไม่ส่งภาพหรือ landmark ดิบ
 * -> ขนาดเล็ก (80 ไบต์/เฟรม), ไม่ส่งภาพกล้องของผู้เล่นออกจากเครื่อง (ความเป็นส่วนตัว)
 * การตัดสินหมัด: ฝ่ายรับเป็นผู้ยืนยัน (defender-authoritative) เพื่อให้การหลบบนจอตัวเองยุติธรรม
 */
export type NetMessage =
  | { t: 'hello'; name: string; stance: 'orthodox' | 'southpaw'; version: number }
  | { t: 'pose'; seq: number; time: number; data: ArrayBuffer }
  | { t: 'hitClaim'; seq: number; side: Side; zone: 'head' | 'body'; speed: number; time: number }
  | { t: 'hitConfirm'; seq: number; damage: number; blocked: boolean; knockdown: boolean; ko: boolean }
  | { t: 'state'; round: number; timeLeft: number; phase: string }
  | { t: 'ping'; time: number }
  | { t: 'pong'; time: number };

export const PROTOCOL_VERSION = 1;
const Q = 32767;

// โครงสร้าง: torsoOffset(3×int16 มม.) chest(4) head(4) + ต่อแขน: upper(3) fore(3) bend(3) hasHand(1) hand(4)
export const POSE_BYTES = 2 * (3 + 4 + 4 + 2 * (3 + 3 + 3 + 1 + 4)) + 2;

export function encodePose(p: PoseTarget): ArrayBuffer {
  const buf = new ArrayBuffer(POSE_BYTES);
  const v = new DataView(buf);
  let o = 0;
  const i16 = (x: number) => {
    v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(x))), true);
    o += 2;
  };
  const vec = (a: Vector3, s: number) => {
    i16(a.x * s);
    i16(a.y * s);
    i16(a.z * s);
  };
  const quat = (q: Quaternion) => {
    i16(q.x * Q);
    i16(q.y * Q);
    i16(q.z * Q);
    i16(q.w * Q);
  };
  vec(p.torsoOffset, 1000);
  quat(p.chest);
  quat(p.head);
  for (const s of ['L', 'R'] as Side[]) {
    const a = p.arms[s];
    vec(a.upper, Q);
    vec(a.fore, Q);
    vec(a.bendAxis, Q);
    i16(a.hand ? 1 : 0);
    quat(a.hand ?? new Quaternion());
  }
  i16(p.confidence * 1000);
  return buf;
}

export function decodePose(buf: ArrayBuffer, out: PoseTarget = makeRestPose()): PoseTarget {
  const v = new DataView(buf);
  let o = 0;
  const i16 = () => {
    const x = v.getInt16(o, true);
    o += 2;
    return x;
  };
  const vec = (a: Vector3, s: number) => a.set(i16() / s, i16() / s, i16() / s);
  const quat = (q: Quaternion) => q.set(i16() / Q, i16() / Q, i16() / Q, i16() / Q).normalize();
  vec(out.torsoOffset, 1000);
  quat(out.chest);
  quat(out.head);
  for (const s of ['L', 'R'] as Side[]) {
    const a = out.arms[s];
    vec(a.upper, Q).normalize();
    vec(a.fore, Q).normalize();
    vec(a.bendAxis, Q).normalize();
    const has = i16();
    const hq = quat(new Quaternion());
    a.hand = has ? hq : null;
  }
  out.confidence = i16() / 1000;
  return out;
}

export interface NetTransport {
  send(m: NetMessage): void;
  onMessage: ((m: NetMessage) => void) | null;
  close(): void;
}

/** ช่องทางจำลองในเครื่อง (มีหน่วงเวลา) ไว้ทดสอบระบบออนไลน์โดยไม่ต้องมีเซิร์ฟเวอร์ */
export function loopbackPair(latencyMs = 60): [NetTransport, NetTransport] {
  const mk = (): NetTransport & { peer?: NetTransport } => ({ send: () => {}, onMessage: null, close: () => {} });
  const a = mk();
  const b = mk();
  a.send = (m) => setTimeout(() => b.onMessage?.(m), latencyMs);
  b.send = (m) => setTimeout(() => a.onMessage?.(m), latencyMs);
  return [a, b];
}
