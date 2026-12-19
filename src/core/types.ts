import { Quaternion, Vector3 } from 'three';

export type Side = 'L' | 'R';
export const SIDES: readonly Side[] = ['L', 'R'];

export interface P3 {
  x: number;
  y: number;
  z: number;
  /** ความมั่นใจของ landmark 0..1 (visibility จาก MediaPipe) */
  v?: number;
}

/** ดัชนี landmark ของ MediaPipe Pose (33 จุด) ที่ใช้ */
export const POSE = {
  NOSE: 0,
  L_EAR: 7,
  R_EAR: 8,
  L_SHOULDER: 11,
  R_SHOULDER: 12,
  L_ELBOW: 13,
  R_ELBOW: 14,
  L_WRIST: 15,
  R_WRIST: 16,
  L_PINKY: 17,
  R_PINKY: 18,
  L_INDEX: 19,
  R_INDEX: 20,
  L_HIP: 23,
  R_HIP: 24,
} as const;

/** ดัชนี landmark ของ MediaPipe Hand (21 จุด) ที่ใช้ */
export const HAND = { WRIST: 0, INDEX_MCP: 5, MIDDLE_MCP: 9, PINKY_MCP: 17 } as const;

export interface HandObservation {
  /** ข้างของผู้เล่น (จับคู่กับข้อมือของ Pose ไม่ได้อาศัย label handedness) */
  side: Side;
  world: P3[];
  image: P3[];
  score: number;
}

/** ผลการติดตามหนึ่งเฟรมจากกล้อง (ยังเป็นพิกัดของ MediaPipe) */
export interface TrackingFrame {
  /** performance.now() ของเวลาที่เฟรมกล้องพร้อมใช้งาน (หรือ captureTime ถ้าเบราว์เซอร์ให้มา) */
  frameTime: number;
  /** เวลาที่ inference เสร็จ */
  doneTime: number;
  poseMs: number;
  handMs: number;
  /** 33 world landmarks (เมตร, จุดกำเนิดที่สะโพก) หรือ null ถ้าไม่เจอคน */
  world: P3[] | null;
  /** 33 image landmarks (0..1) */
  image: P3[] | null;
  hands: HandObservation[];
  videoWidth: number;
  videoHeight: number;
}

/**
 * ท่าทางเป้าหมายในพิกัดของตัวละคร (root space: หันหน้า +Z, ขึ้น +Y, ซ้ายของตัวละคร = +X)
 * ใช้ร่วมกันทั้งผู้เล่น (จากกล้อง), AI และผู้เล่นออนไลน์ในอนาคต
 */
export interface ArmTarget {
  upper: Vector3; // ทิศต้นแขน (ไหล่ -> ศอก)
  fore: Vector3; // ทิศปลายแขน (ศอก -> ข้อมือ)
  bendAxis: Vector3; // แกนพับศอก (ตั้งฉากกับระนาบแขน)
  hand: Quaternion | null; // การหมุนของมือใน root space (null = ตามปลายแขน)
}

export interface PoseTarget {
  /** การเลื่อนลำตัวช่วงบน (slip ซ้าย/ขวา = x, duck = -y) หน่วยเมตร */
  torsoOffset: Vector3;
  /** การหมุนของอก (yaw/roll/pitch) ใน root space */
  chest: Quaternion;
  head: Quaternion;
  arms: Record<Side, ArmTarget>;
  /** ความมั่นใจรวมของ pose 0..1 */
  confidence: number;
}

export function makeRestPose(): PoseTarget {
  const arm = (): ArmTarget => ({
    upper: new Vector3(0, -1, 0),
    fore: new Vector3(0, -1, 0),
    bendAxis: new Vector3(-1, 0, 0),
    hand: null,
  });
  return {
    torsoOffset: new Vector3(),
    chest: new Quaternion(),
    head: new Quaternion(),
    arms: { L: arm(), R: arm() },
    confidence: 0,
  };
}

export function clonePose(p: PoseTarget): PoseTarget {
  const arm = (a: ArmTarget): ArmTarget => ({
    upper: a.upper.clone(),
    fore: a.fore.clone(),
    bendAxis: a.bendAxis.clone(),
    hand: a.hand ? a.hand.clone() : null,
  });
  return {
    torsoOffset: p.torsoOffset.clone(),
    chest: p.chest.clone(),
    head: p.head.clone(),
    arms: { L: arm(p.arms.L), R: arm(p.arms.R) },
    confidence: p.confidence,
  };
}

export type PunchType = 'jab' | 'cross' | 'hookL' | 'hookR' | 'upperL' | 'upperR';
export type DefenseType = 'guard' | 'slipL' | 'slipR' | 'duck';
export type ActionType = PunchType | DefenseType;

export const ACTION_LABEL_TH: Record<ActionType, string> = {
  jab: 'แย็บ (Jab)',
  cross: 'หมัดตรง (Cross)',
  hookL: 'ฮุกซ้าย',
  hookR: 'ฮุกขวา',
  upperL: 'อัปเปอร์คัตซ้าย',
  upperR: 'อัปเปอร์คัตขวา',
  guard: 'การ์ด',
  slipL: 'Slip ซ้าย',
  slipR: 'Slip ขวา',
  duck: 'ก้มหลบ (Duck)',
};
