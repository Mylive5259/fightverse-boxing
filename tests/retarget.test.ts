import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BoxerRig, DIM } from '../src/character/boxerRig';
import { mpToChar } from '../src/core/math';
import { POSE } from '../src/core/types';
import { BodySolver, refineDepth } from '../src/tracking/bodySolver';
import { look, synthFrame } from './helpers';

describe('การแปลงพิกัด MediaPipe -> ตัวละคร', () => {
  it('ต่อยเข้าหากล้อง (z ลดลง) = ไปข้างหน้า +Z ของตัวละคร', () => {
    expect(mpToChar({ x: 0, y: 0, z: -0.5 }).z).toBeCloseTo(0.5);
  });
  it('ด้านซ้ายของผู้เล่น (x มากในภาพที่ไม่กลับด้าน) = +X = ซ้ายของตัวละคร', () => {
    expect(mpToChar({ x: 0.2, y: 0, z: 0 }).x).toBeCloseTo(0.2);
  });
  it('y ของ MediaPipe ชี้ลง -> +Y ขึ้น', () => {
    expect(mpToChar({ x: 0, y: -1, z: 0 }).y).toBeCloseTo(1);
  });
});

describe('BodySolver + Live Retargeting', () => {
  it('แขนซ้ายเหยียดตรงไปข้างหน้า -> นวมซ้ายของตัวละครอยู่หน้าไหล่ซ้ายเต็มระยะแขน', () => {
    const solver = new BodySolver();
    const rig = new BoxerRig(look);
    const f = synthFrame(
      { [POSE.L_ELBOW]: new Vector3(0.19, 0.45, 0.28), [POSE.L_WRIST]: new Vector3(0.19, 0.45, 0.54) },
      1000,
    );
    const pose = solver.solve(f)!;
    expect(pose.arms.L.upper.z).toBeGreaterThan(0.95);
    expect(pose.arms.L.fore.z).toBeGreaterThan(0.95);
    rig.apply(pose, 0);
    const sh = rig.shoulderPos('L');
    const g = rig.glovePos('L');
    const reach = DIM.upper + DIM.fore + DIM.handToGlove;
    expect(g.z - sh.z).toBeGreaterThan(reach * 0.9);
    expect(Math.abs(g.y - sh.y)).toBeLessThan(0.08);
    expect(g.x).toBeGreaterThan(0); // ข้างซ้าย (+X)
  });

  it('แขนขวากางออกด้านข้าง -> นวมขวาไปทาง -X', () => {
    const solver = new BodySolver();
    const rig = new BoxerRig(look);
    const pose = solver.solve(
      synthFrame({ [POSE.R_ELBOW]: new Vector3(-0.47, 0.45, 0), [POSE.R_WRIST]: new Vector3(-0.73, 0.45, 0) }, 1000),
    )!;
    rig.apply(pose, 0);
    const g = rig.glovePos('R');
    const sh = rig.shoulderPos('R');
    expect(sh.x - g.x).toBeGreaterThan(0.5);
  });

  it('ศอกงอ 90° (ฮุก) ถูกส่งต่อเป็นมุมพับศอกจริงของตัวละคร', () => {
    const solver = new BodySolver();
    solver.forwardGain = 1; // ทดสอบเรขาคณิตล้วน
    const pose = solver.solve(
      synthFrame({ [POSE.L_ELBOW]: new Vector3(0.45, 0.45, 0.05), [POSE.L_WRIST]: new Vector3(0.43, 0.45, 0.31) }, 1000),
    )!;
    const angle = (pose.arms.L.upper.angleTo(pose.arms.L.fore) * 180) / Math.PI;
    expect(angle).toBeGreaterThan(80);
    expect(angle).toBeLessThan(100);
  });

  it('slip ซ้าย/ขวา และ duck จากการเลื่อนศีรษะในภาพ (หลังคาลิเบรต)', () => {
    const solver = new BodySolver();
    solver.beginCalibration('neutral');
    for (let i = 0; i < 20; i++) solver.solve(synthFrame({}, i * 33));
    solver.endCalibration();
    expect(solver.calib.hasNeutral).toBe(true);
    // ผู้เล่นเอียงหัวไปทางซ้ายของตัวเอง = ขวาของภาพ = +x
    let p = solver.solve(synthFrame({}, 2000, new Vector3(0.2, 0, 0)))!;
    for (let i = 1; i < 10; i++) p = solver.solve(synthFrame({}, 2000 + i * 33, new Vector3(0.2, 0, 0)))!;
    expect(solver.features.slipX).toBeGreaterThan(0.3);
    expect(p.torsoOffset.x).toBeGreaterThan(0.1);
    for (let i = 0; i < 10; i++) p = solver.solve(synthFrame({}, 3000 + i * 33, new Vector3(0, -0.2, 0)))!;
    expect(solver.features.duck).toBeGreaterThan(0.3);
    expect(p.torsoOffset.y).toBeLessThan(-0.1);
  });

  it('ไม่เห็นผู้เล่น -> คืน null (ตัวละครคงท่าเดิม ไม่เล่นแอนิเมชันแทน)', () => {
    const solver = new BodySolver();
    expect(solver.solve({ ...synthFrame({}, 0), world: null, image: null })).toBeNull();
  });

  it('refineDepth: แขนชี้เข้ากล้องที่ความลึกถูกประเมินต่ำไป ถูกเติมความลึกจากความยาวแขน', () => {
    const v = new Vector3(0.02, 0.03, 0.05); // ระยะในระนาบภาพสั้นมาก แต่ z ประเมินได้แค่ 5 ซม.
    refineDepth(v, 0.28);
    expect(v.z).toBeGreaterThan(0.18);
  });

  it('ขาใช้ IK ให้เท้าอยู่กับที่ แม้ผู้เล่นย่อตัว (duck)', () => {
    const solver = new BodySolver();
    const rig = new BoxerRig(look);
    const pose = solver.solve(synthFrame({}, 0))!;
    pose.torsoOffset.set(0, -0.3, 0);
    rig.apply(pose, 0);
    for (const s of ['L', 'R'] as const) {
      const ankle = rig.shin[s].localToWorld(new Vector3(0, -DIM.shin, 0));
      expect(ankle.distanceTo(rig.feet[s])).toBeLessThan(0.02);
    }
    expect(rig.hips.position.y).toBeLessThan(DIM.hipH - 0.1);
  });
});

describe('ตั้งกล้องเฉียง (camera azimuth)', () => {
  it('กล้องอยู่ทางซ้าย 30°: หมัดที่พุ่งไปหาคู่ต่อสู้ยังถูกแปลงเป็น +Z ของตัวละคร', () => {
    const solver = new BodySolver();
    solver.calib.cameraAzimuthDeg = 30;
    const rot = (v: Vector3) => v.clone().applyAxisAngle(new Vector3(0, 1, 0), (-30 * Math.PI) / 180); // true -> camera frame
    const joints: Record<number, Vector3> = {
      [POSE.L_SHOULDER]: rot(new Vector3(0.19, 0.45, 0)),
      [POSE.R_SHOULDER]: rot(new Vector3(-0.19, 0.45, 0)),
      [POSE.L_ELBOW]: rot(new Vector3(0.19, 0.45, 0.28)),
      [POSE.L_WRIST]: rot(new Vector3(0.19, 0.45, 0.54)),
    };
    const pose = solver.solve(synthFrame(joints, 1000))!;
    expect(pose.arms.L.upper.z).toBeGreaterThan(0.95);
    expect(Math.abs(solver.features.yaw)).toBeLessThan(0.05); // ลำตัวหันตรงไปหาคู่ต่อสู้
  });
});

import { enforceFistInFront, solveRayDepth } from '../src/tracking/bodySolver';
import { makeRestPose } from '../src/core/types';
import { FIGHT_DISTANCE } from '../src/game/scene';

describe('กันหมัดไปด้านหลัง / ทะลุคู่ต่อสู้ (จากการทดสอบบน iPhone จริง)', () => {
  it('solveRayDepth: ถ้าโมเดลไม่แน่ใจ เลือกคำตอบที่อยู่ด้านหน้า', () => {
    // ข้อต่อแม่อยู่ที่ z=0 ห่างกล้อง 2 ม., ข้อต่อลูกเห็นในภาพใกล้ๆ กัน -> มี 2 คำตอบ หน้า/หลัง
    const z = solveRayDepth([0.01, 0], 2, new Vector3(0, 0, 0), 0.27, -0.02, null);
    expect(z).toBeGreaterThan(0.15);
  });
  it('solveRayDepth: ใช้คำตอบด้านหลังเมื่อโมเดลบอกชัดว่าอยู่ด้านหลัง', () => {
    const z = solveRayDepth([0.01, 0], 2, new Vector3(0, 0, 0), 0.27, -0.25, null);
    expect(z).toBeLessThan(-0.15);
  });
  it('enforceFistInFront: กำปั้นหลังแนวไหล่ถูกสะท้อนกลับมาด้านหน้า', () => {
    const u = new Vector3(0, -0.05, -0.1);
    const f = new Vector3(0, 0.02, -0.25);
    enforceFistInFront(u, f);
    expect(u.z + f.z).toBeGreaterThan(0);
  });
  it('นวมที่ต่อยเลยเข้าไปในศีรษะคู่ต่อสู้ ถูกหยุดที่ผิว ไม่ทะลุออกด้านหลัง', () => {
    const p = new BoxerRig(look);
    const c = new BoxerRig(look);
    c.root.position.set(0, 0, FIGHT_DISTANCE - 0.1); // ใกล้ขึ้นเพื่อให้แขนยาวพอทะลุ
    c.root.rotation.y = Math.PI;
    c.root.updateMatrixWorld(true);
    c.apply(makeRestPose(), 0);
    const pose = makeRestPose();
    const head = c.headPos();
    const sh = p.shoulderPos('L');
    pose.arms.L.upper.copy(head.clone().sub(sh).normalize());
    pose.arms.L.fore.copy(pose.arms.L.upper);
    p.apply(pose, 0);
    expect(p.glovePos('L').distanceTo(head)).toBeLessThan(DIM.headR); // ทะลุจริงก่อนแก้
    expect(p.constrainGloves(c.obstacles())).toBe(true);
    const g = p.glovePos('L');
    expect(g.distanceTo(head)).toBeGreaterThan(DIM.headR + DIM.gloveR - 0.02);
    expect(g.z).toBeLessThan(head.z); // อยู่ฝั่งผู้เล่น ไม่ใช่หลังศีรษะคู่ต่อสู้
  });
});

import { mirrorFrame } from '../src/tracking/bodySolver';
describe('ตัวเลือกจากผลทดสอบ iPhone', () => {
  it('mirror: ภาพกลับด้าน -> แขนซ้ายจริงยังขับแขนซ้ายของตัวละคร', () => {
    const f = synthFrame({ [POSE.L_ELBOW]: new Vector3(0.19, 0.45, 0.28), [POSE.L_WRIST]: new Vector3(0.19, 0.45, 0.54) }, 1000);
    const flipped = mirrorFrame(f); // จำลองกล้องที่ส่งภาพกลับด้านมา
    const solver = new BodySolver();
    solver.mirror = true;
    const pose = solver.solve(flipped)!;
    expect(pose.arms.L.upper.z).toBeGreaterThan(0.95);
  });
  it('forwardGain ขยายการพุ่งไปข้างหน้า', () => {
    const mk = (gain: number) => {
      const s = new BodySolver();
      s.forwardGain = gain;
      return s.solve(synthFrame({ [POSE.L_ELBOW]: new Vector3(0.22, 0.3, 0.15), [POSE.L_WRIST]: new Vector3(0.2, 0.4, 0.35) }, 1000))!.arms.L.fore.z;
    };
    expect(mk(2)).toBeGreaterThan(mk(1));
  });
});

describe('0.1.5: หมัดตรงต้องพุ่งไปข้างหน้า ไม่ใช่ชูมือขึ้น', () => {
  it('ข้อมือเลือกคำตอบด้านหน้าเสมอ แม้โมเดลเดาว่าอยู่ด้านหลัง', () => {
    const z = solveRayDepth([0.01, 0], 2, new Vector3(0, 0, 0.1), 0.26, -0.1, -0.15, true);
    expect(z).toBeGreaterThan(0.25);
  });
});
