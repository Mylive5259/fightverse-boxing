import { Euler, Quaternion, Vector3 } from 'three';
import { clamp, lerp, mpToChar, quatFromBasisPair } from '../core/math';
import { HAND, POSE, makeRestPose, type P3, type PoseTarget, type Side, type TrackingFrame } from '../core/types';
import { solveArmIK } from '../retarget/armIK';
import { LandmarkFilter } from './oneEuro';

/**
 * ค่าที่ได้จากการคาลิเบรต
 * - neutral*: ตำแหน่งศีรษะ/ไหล่ในภาพตอนยืนการ์ดปกติ (ใช้วัด slip / duck)
 * - upperLen / foreLen: ความยาวแขนจริงของผู้เล่น (จากท่ากางแขน) ใช้เติมความลึกแกน z ที่กล้องเดียววัดได้ไม่แม่น
 */
export interface Calibration {
  neutralHeadX: number; // px
  neutralHeadY: number; // px
  neutralShoulderW: number; // px
  upperLen: Record<Side, number>; // m
  foreLen: Record<Side, number>; // m
  hasNeutral: boolean;
  hasLimbs: boolean;
  /** ความสั่นของข้อมือตอนยืนนิ่ง (มม., RMS) — ตัวชี้วัดคุณภาพการติดตาม */
  wristJitterMm: number | null;
  /**
   * ระยะนวมไปข้างหน้าไหล่ (ม., สัดส่วนแขนตัวละคร) ตอนผู้เล่นยืนการ์ด — วัดตอนคาลิเบรต
   * ใช้ปรับสเกลระยะหมัด: การ์ดของผู้เล่น -> การ์ดของตัวละคร, แขนเหยียดสุด -> เหยียดสุด
   */
  guardForward: Record<Side, number> | null;
  /** ความกว้างไหล่ตามหน่วยของ MediaPipe world (ม.) ตอนท่าปกติ */
  worldShoulderW: number;
  /** มุมมองแนวนอนของกล้องหน้า (องศา) ใช้คำนวณระยะผู้เล่น-กล้อง */
  hfovDeg: number;
  /**
   * ตำแหน่งกล้องเทียบกับทิศที่ผู้เล่นหันไปหาคู่ต่อสู้ (องศา, + = กล้องอยู่ทางซ้ายของผู้เล่น)
   * ตั้งกล้องเฉียง ~30° ช่วยให้หมัดตรงมีการเคลื่อนที่ในภาพ (กล้องเดียวมองความลึกได้แย่)
   */
  cameraAzimuthDeg: number;
  /**
   * มุมก้ม/เงยของกล้อง (องศา, + = กล้องอยู่ต่ำแล้วเงยขึ้น) — วัดจากท่า "ยื่นแขนตรงไปข้างหน้า"
   * กล้องที่วางต่ำทำให้หมัดตรงดูเหมือนยกแขนขึ้น ต้องหมุนชดเชย
   */
  cameraPitchDeg: number;
}

export function defaultCalibration(): Calibration {
  return {
    neutralHeadX: 0,
    neutralHeadY: 0,
    neutralShoulderW: 1,
    upperLen: { L: 0.28, R: 0.28 },
    foreLen: { L: 0.26, R: 0.26 },
    hasNeutral: false,
    hasLimbs: false,
    wristJitterMm: null,
    worldShoulderW: 0.34,
    hfovDeg: 74, // กล้องหน้า iPhone 13 ที่สัดส่วน 4:3 ≈ 74° (ปรับได้ด้วย ?hfov=)
    cameraAzimuthDeg: 0,
    cameraPitchDeg: 0,
    guardForward: null,
  };
}

/** ค่าดิบที่คำนวณระหว่างแก้ท่า ใช้ต่อในระบบตรวจจับท่า/ดีบัก */
export interface BodyFeatures {
  slipX: number; // หน่วย = ความกว้างไหล่ (+ = ไปทางซ้ายของผู้เล่น)
  duck: number; // หน่วย = ความกว้างไหล่ (+ = ก้มลง)
  yaw: number; // rad
  roll: number; // rad
  armVis: Record<Side, number>;
  handTracked: Record<Side, boolean>;
}

const ARM_IDX: Record<Side, { sh: number; el: number; wr: number; idx: number; pk: number }> = {
  L: { sh: POSE.L_SHOULDER, el: POSE.L_ELBOW, wr: POSE.L_WRIST, idx: POSE.L_INDEX, pk: POSE.L_PINKY },
  R: { sh: POSE.R_SHOULDER, el: POSE.R_ELBOW, wr: POSE.R_WRIST, idx: POSE.R_INDEX, pk: POSE.R_PINKY },
};

export const HAND_REST_FWD = new Vector3(0, -1, 0);
export const HAND_REST_SIDE = new Vector3(0, 0, 1);
const UP = new Vector3(0, 1, 0);

export class BodySolver {
  calib: Calibration = defaultCalibration();
  features: BodyFeatures = {
    slipX: 0,
    duck: 0,
    yaw: 0,
    roll: 0,
    armVis: { L: 0, R: 0 },
    handTracked: { L: false, R: false },
  };
  /** เปิด/ปิดการเติมความลึกจากความยาวแขนที่คาลิเบรต */
  depthAssist = true;
  /** กลับซ้าย-ขวา: บางเบราว์เซอร์/อุปกรณ์ส่งภาพกล้องหน้าแบบกลับด้านมา */
  mirror = false;
  /** ขยายการเคลื่อนที่ไปด้านหน้า (กล้องเดียวมักประเมินความลึกของหมัดต่ำกว่าจริง) */
  forwardGain = 1;
  /** ระยะนวมไปข้างหน้าไหล่ของตัวละครตอนการ์ด (ม.) */
  charGuardForward = 0.22;
  private guardSamples: Record<Side, number[]> = { L: [], R: [] };
  private worldF = new LandmarkFilter(1.0, 4.0);
  private imageF = new LandmarkFilter(1.0, 4.0);
  private handF: Record<Side, LandmarkFilter> = { L: new LandmarkFilter(1.0, 4.0), R: new LandmarkFilter(1.0, 4.0) };
  private pose: PoseTarget = makeRestPose();
  private W: Vector3[] = Array.from({ length: 33 }, () => new Vector3());
  /** พิกัดในกรอบกล้อง (ก่อนหมุนชดเชยมุมกล้อง) */
  private Wc: Vector3[] = Array.from({ length: 33 }, () => new Vector3());
  private camRot = new Quaternion();
  private lastT = 0;
  private calibSamples: { head: [number, number][]; sw: number[]; wsw: number[]; wrists: Vector3[][]; limbs: Record<Side, [number, number][]> } | null = null;
  private calibMode: 'neutral' | 'limbs' | 'reach' | null = null;
  private reachSamples: Vector3[] = [];
  private prevDepth: Record<Side, { el: number | null; wr: number | null }> = { L: { el: null, wr: null }, R: { el: null, wr: null } };

  /** ประมาณระยะผู้เล่น-กล้อง (ม.) จากความกว้างไหล่ในภาพเทียบกับขนาดจริงที่โมเดลประเมิน */
  estimateDistance(frame: TrackingFrame): number | null {
    if (!frame.world || !frame.image) return null;
    const l = frame.image[POSE.L_SHOULDER];
    const r = frame.image[POSE.R_SHOULDER];
    const swPx = Math.hypot((l.x - r.x) * frame.videoWidth, (l.y - r.y) * frame.videoHeight);
    const wl = frame.world[POSE.L_SHOULDER];
    const wr = frame.world[POSE.R_SHOULDER];
    const swW = Math.max(Math.hypot(wl.x - wr.x, wl.y - wr.y), 0.15);
    const fpx = Math.max(frame.videoWidth, frame.videoHeight) / 2 / Math.tan(((this.calib.hfovDeg * Math.PI) / 180) / 2);
    return swPx > 1 ? fpx / (swPx / swW) : null;
  }

  /** แบบจำลองกล้อง pinhole: ระยะผู้เล่น D จากความกว้างไหล่ในภาพ + มุมมองกล้อง */
  cameraModel(frame: TrackingFrame) {
    const Wpx = frame.videoWidth;
    const Hpx = frame.videoHeight;
    // มุมมองกล้องกำหนดตามด้านยาวของภาพ (ถือมือถือแนวตั้ง/แนวนอนได้ทั้งคู่)
    const fpx = Math.max(Wpx, Hpx) / 2 / Math.tan(((this.calib.hfovDeg * Math.PI) / 180) / 2);
    const pxPerM = this.calib.neutralShoulderW / Math.max(this.calib.worldShoulderW, 0.1);
    const D = fpx / pxPerM;
    const ray = (p: P3): [number, number] => [(p.x * Wpx - Wpx / 2) / fpx, -(p.y * Hpx - Hpx / 2) / fpx];
    const backProject = (p: P3, z: number) => {
      const [ax, ay] = ray(p);
      return new Vector3(ax * (D - z), ay * (D - z), z);
    };
    return { D, fpx, pxPerM, ray, backProject };
  }

  /** แปลงผลการติดตามหนึ่งเฟรมเป็นท่าทางเป้าหมายของตัวละคร; คืน null ถ้าไม่เห็นผู้เล่น */
  solve(frame: TrackingFrame): PoseTarget | null {
    if (!frame.world || !frame.image) return null;
    if (this.mirror) frame = mirrorFrame(frame);
    const t = frame.frameTime / 1000;
    const world = this.worldF.apply(frame.world!, t);
    const image = this.imageF.apply(frame.image!, t);
    // กรอบกล้อง -> กรอบตัวละคร: หมุนรอบแกนตั้งตามมุมที่ตั้งกล้อง
    const az = (this.calib.cameraAzimuthDeg * Math.PI) / 180;
    // ชดเชยมุมกล้อง: เงย (รอบแกน X) แล้วหัน (รอบแกน Y)
    this.camRot
      .setFromAxisAngle(UP, az)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (this.calib.cameraPitchDeg * Math.PI) / 180));
    for (let i = 0; i < 33; i++) {
      mpToChar(world[i], this.Wc[i]);
      this.W[i].copy(this.Wc[i]).applyQuaternion(this.camRot);
    }
    const W = this.W;
    const Wc = this.Wc;
    const px = (p: P3) => [p.x * frame.videoWidth, p.y * frame.videoHeight] as const;

    this.collectCalibration(image, frame);

    // ---------- ลำตัว ----------
    const [lsx, lsy] = px(image[POSE.L_SHOULDER]);
    const [rsx, rsy] = px(image[POSE.R_SHOULDER]);
    const shoulderVec = new Vector3().subVectors(W[POSE.L_SHOULDER], W[POSE.R_SHOULDER]);
    const yaw = clamp(Math.atan2(-shoulderVec.z, shoulderVec.x), -1.1, 1.1);
    const roll = clamp(Math.atan2(-(lsy - rsy), lsx - rsx), -0.6, 0.6);

    // slip / duck วัดจากการเคลื่อนของศีรษะในภาพเทียบกับท่ายืนปกติ (ไม่ต้องเห็นสะโพก)
    const [hx, hy] = px(image[POSE.NOSE]);
    const swNow = Math.hypot(lsx - rsx, lsy - rsy);
    if (!this.calib.hasNeutral) {
      // ยังไม่คาลิเบรต: ใช้ค่าปัจจุบันค่อยๆ เป็นค่ากลาง (ป้องกันตัวละครเอียงค้าง)
      const k = this.calib.neutralShoulderW === 1 ? 1 : 0.02;
      this.calib.neutralHeadX = lerp(this.calib.neutralHeadX, hx, k);
      this.calib.neutralHeadY = lerp(this.calib.neutralHeadY, hy, k);
      this.calib.neutralShoulderW = lerp(this.calib.neutralShoulderW, swNow, k);
    }
    const sw0 = Math.max(this.calib.neutralShoulderW, 1);
    // ภาพเห็นเฉพาะการเลื่อนที่ตั้งฉากกับแกนกล้อง -> หารด้วย cos(มุมกล้อง)
    const rawSlip = (hx - this.calib.neutralHeadX) / sw0 / Math.max(Math.cos(az), 0.5);
    const rawDuck = (hy - this.calib.neutralHeadY) / sw0;
    // ค่ากลางเลื่อนตามผู้เล่นช้าๆ (~6 วินาที) แก้ปัญหาตัวละครย่อ/เอียงค้างเมื่อผู้เล่นขยับตำแหน่งหลังคาลิเบรต
    // slip/duck จริงเกิดสั้นกว่า 1 วินาที จึงแทบไม่ถูกกลืน
    if (this.calib.hasNeutral && this.lastT > 0) {
      const dt = clamp(t - this.lastT, 0, 0.2);
      const k = 1 - Math.exp(-dt / 6);
      this.calib.neutralHeadX = lerp(this.calib.neutralHeadX, hx, k);
      this.calib.neutralHeadY = lerp(this.calib.neutralHeadY, hy, k);
    }
    this.lastT = t;
    const dead = (v: number, d: number) => (Math.abs(v) < d ? 0 : v);
    const slipX = clamp(dead(rawSlip, 0.08), -1.5, 1.5);
    const duck = clamp(dead(rawDuck, 0.1), -0.5, 1.5);

    const pitch = clamp(duck, 0, 1.2) * 0.45;
    this.pose.chest.setFromEuler(new Euler(pitch, yaw, roll, 'YXZ'));
    const SHOULDER_M = 0.38;
    this.pose.torsoOffset.set(clamp(slipX * SHOULDER_M, -0.38, 0.38), -clamp(duck * SHOULDER_M, -0.05, 0.5), 0);

    // ศีรษะ: หันซ้ายขวาจากจมูกเทียบกับหู
    const earMid = new Vector3().addVectors(W[POSE.L_EAR], W[POSE.R_EAR]).multiplyScalar(0.5);
    const face = new Vector3().subVectors(W[POSE.NOSE], earMid);
    const headYaw = clamp(Math.atan2(face.x, Math.max(face.z, 0.01)), -0.9, 0.9);
    this.pose.head.setFromEuler(new Euler(0, headYaw, roll * 0.5, 'YXZ'));

    // ---------- แขน ----------
    for (const side of ['L', 'R'] as Side[]) {
      const ix = ARM_IDX[side];
      // ใช้ค่าความมั่นใจที่สูงกว่าระหว่าง image/world landmark (บางเครื่องรายงาน world visibility ต่ำผิดปกติ)
      const vOf = (i: number) => Math.max(world[i].v ?? 0, image[i].v ?? 0);
      const vis = Math.min(vOf(ix.el), vOf(ix.wr));
      this.features.armVis[side] = vis;
      const arm = this.pose.arms[side];
      if (vis < 0.08) continue; // มองไม่เห็นแขนข้างนี้เลย: คงท่าเดิมไว้
      const u = new Vector3().subVectors(W[ix.el], W[ix.sh]);
      const f = new Vector3().subVectors(W[ix.wr], W[ix.el]);
      if (this.depthAssist && this.calib.hasLimbs && this.calib.hasNeutral) {
        // สร้างข้อต่อแขน 3D จากตำแหน่งในภาพ (วัดได้แม่น) + ความยาวแขนที่รู้ + perspective ของกล้อง
        const cam = this.cameraModel(frame);
        const midZ = (Wc[POSE.L_SHOULDER].z + Wc[POSE.R_SHOULDER].z) / 2;
        const pSh = cam.backProject(image[ix.sh], Wc[ix.sh].z - midZ);
        const prev = this.prevDepth[side];
        const zEl = solveRayDepth(cam.ray(image[ix.el]), cam.D, pSh, this.calib.upperLen[side], Wc[ix.el].z - midZ, prev.el, false);
        const pEl = cam.backProject(image[ix.el], zEl);
        // ข้อมือ: ในมวยกำปั้นแทบไม่เคยอยู่หลังศอก -> เลือกคำตอบด้านหน้าเสมอ (แก้อาการ "หมัดตรงกลายเป็นชูมือ")
        const zWr = solveRayDepth(cam.ray(image[ix.wr]), cam.D, pEl, this.calib.foreLen[side], Wc[ix.wr].z - midZ, prev.wr, true);
        const pWr = cam.backProject(image[ix.wr], zWr);
        prev.el = zEl;
        prev.wr = zWr;
        u.subVectors(pEl, pSh);
        f.subVectors(pWr, pEl);
        if (this.calibMode === 'reach') this.reachSamples.push(u.clone().add(f).normalize());
        u.applyQuaternion(this.camRot);
        f.applyQuaternion(this.camRot);
      } else if (this.calibMode === 'reach') {
        // ไม่มีข้อมูลความยาวแขน: ใช้ทิศจากโมเดลในกรอบกล้อง
        this.reachSamples.push(new Vector3().subVectors(Wc[ix.wr], Wc[ix.sh]).normalize());
      }
      if (u.lengthSq() < 1e-8 || f.lengthSq() < 1e-8) continue;
      // ข้อจำกัดทางกายภาพของมวย: กำปั้นไม่ไปอยู่หลังแนวไหล่ (กล้องเดียวมักสับสนหน้า/หลัง)
      enforceFistInFront(u, f);
      if (this.forwardGain !== 1) {
        if (u.z > 0) u.z *= this.forwardGain;
        if (f.z > 0) f.z *= this.forwardGain;
      }
      u.normalize();
      f.normalize();
      // ---- ปรับสเกลระยะหมัดตามการ์ดของผู้เล่น ----
      // ตำแหน่งนวมตามสัดส่วนแขนตัวละคร (ไหล่ = จุดกำเนิด)
      const g = u.clone().multiplyScalar(CH_UPPER).addScaledVector(f, CH_FORE);
      if (this.calibMode === 'neutral') this.guardSamples[side].push(g.z);
      const gf = this.calib.guardForward?.[side];
      if (gf !== undefined && gf !== null) {
        const z2 = remapForward(g.z, gf, this.charGuardForward, CH_UPPER + CH_FORE);
        if (Math.abs(z2 - g.z) > 1e-3) {
          g.z = z2;
          // แก้ IK แขนใหม่ให้นวมไปถึงตำแหน่งที่ปรับแล้ว โดยคงทิศพับศอกเดิมของผู้เล่น
          solveArmIK(new Vector3(), g, u.clone(), CH_UPPER, CH_FORE, { upper: u, fore: f, bendAxis: new Vector3(), hand: null });
        }
      }
      const axis = new Vector3().crossVectors(u, f);
      if (axis.length() > 0.12) {
        arm.bendAxis.copy(axis.normalize());
      } else {
        // แขนเกือบเหยียดตรง: คงแกนพับเดิม แต่ปรับให้ตั้งฉากกับต้นแขน
        arm.bendAxis.addScaledVector(u, -arm.bendAxis.dot(u));
        if (arm.bendAxis.lengthSq() < 1e-6) arm.bendAxis.set(-1, 0, 0).addScaledVector(u, u.x);
        arm.bendAxis.normalize();
      }
      arm.upper.copy(u);
      arm.fore.copy(f);

      // ทิศกำปั้น: ใช้ Hand Landmarker ถ้ามี ไม่งั้นใช้นิ้วชี้/นิ้วก้อยจาก Pose
      const hand = frame.hands.find((h) => h.side === side);
      this.features.handTracked[side] = !!hand;
      let fwd: Vector3 | null = null;
      let sideV: Vector3 | null = null;
      if (hand) {
        const hw = this.handF[side].apply(hand.world, t).map((p) => mpToChar(p).applyQuaternion(this.camRot));
        const mcpMid = new Vector3().addVectors(hw[HAND.INDEX_MCP], hw[HAND.PINKY_MCP]).multiplyScalar(0.5);
        fwd = mcpMid.sub(hw[HAND.WRIST]);
        sideV = new Vector3().subVectors(hw[HAND.INDEX_MCP], hw[HAND.PINKY_MCP]);
      } else if ((world[ix.idx].v ?? 0) > 0.5 && (world[ix.pk].v ?? 0) > 0.5) {
        const mcpMid = new Vector3().addVectors(W[ix.idx], W[ix.pk]).multiplyScalar(0.5);
        fwd = mcpMid.sub(W[ix.wr]);
        sideV = new Vector3().subVectors(W[ix.idx], W[ix.pk]);
      }
      if (fwd && sideV && fwd.lengthSq() > 1e-8 && sideV.lengthSq() > 1e-8) {
        // กันข้อมือหักเกินจริง: บังคับทิศหลักของมือให้ไม่ห่างจากปลายแขนเกิน ~50°
        fwd.normalize();
        if (fwd.angleTo(f) > 0.9) fwd.lerp(f, 0.6).normalize();
        arm.hand = quatFromBasisPair(HAND_REST_FWD, HAND_REST_SIDE, fwd, sideV, arm.hand ?? new Quaternion());
      } else {
        arm.hand = null;
      }
    }

    const vis = [POSE.L_SHOULDER, POSE.R_SHOULDER, POSE.L_ELBOW, POSE.R_ELBOW, POSE.L_WRIST, POSE.R_WRIST].map((i) => world[i].v ?? 1);
    this.pose.confidence = vis.reduce((a, b) => a + b, 0) / vis.length;
    Object.assign(this.features, { slipX, duck, yaw, roll });
    return this.pose;
  }

  // ---------- คาลิเบรต ----------
  beginCalibration(mode: 'neutral' | 'limbs' | 'reach') {
    this.calibMode = mode;
    this.reachSamples = [];
    this.guardSamples = { L: [], R: [] };
    this.calibSamples = { head: [], sw: [], wsw: [], wrists: [], limbs: { L: [], R: [] } };
  }

  calibrationSamples() {
    return this.calibSamples ? (this.calibMode === 'neutral' ? this.calibSamples.head.length : this.calibSamples.limbs.L.length) : 0;
  }

  private collectCalibration(image: P3[], frame: TrackingFrame) {
    if (!this.calibSamples || !this.calibMode || !frame.world) return;
    const s = this.calibSamples;
    if (this.calibMode === 'neutral') {
      const n = image[POSE.NOSE];
      s.head.push([n.x * frame.videoWidth, n.y * frame.videoHeight]);
      const l = image[POSE.L_SHOULDER];
      const r = image[POSE.R_SHOULDER];
      s.sw.push(Math.hypot((l.x - r.x) * frame.videoWidth, (l.y - r.y) * frame.videoHeight));
      const wl = frame.world[POSE.L_SHOULDER];
      const wr = frame.world[POSE.R_SHOULDER];
      s.wsw.push(Math.hypot(wl.x - wr.x, wl.y - wr.y, wl.z - wr.z));
      // ใช้ข้อมูลดิบ (ก่อนกรอง) เพื่อวัด jitter จริงของโมเดล
      s.wrists.push([POSE.L_WRIST, POSE.R_WRIST].map((i) => mpToChar(frame.world![i])));
    } else {
      // ท่า T: แขนอยู่ในระนาบภาพ -> วัดความยาวจากภาพ (แม่นกว่าความลึกที่โมเดลเดา) แปลงเป็นเมตรด้วยความกว้างไหล่
      const pxPerM = this.calib.hasNeutral ? this.calib.neutralShoulderW / Math.max(this.calib.worldShoulderW, 0.1) : 0;
      for (const side of ['L', 'R'] as Side[]) {
        const ix = ARM_IDX[side];
        const w = frame.world;
        const dw = (a: number, b: number) => Math.hypot(w[a].x - w[b].x, w[a].y - w[b].y, w[a].z - w[b].z);
        const di = (a: number, b: number) =>
          Math.hypot((image[a].x - image[b].x) * frame.videoWidth, (image[a].y - image[b].y) * frame.videoHeight) / pxPerM;
        s.limbs[side].push(pxPerM > 0 ? [di(ix.sh, ix.el), di(ix.el, ix.wr)] : [dw(ix.sh, ix.el), dw(ix.el, ix.wr)]);
      }
    }
  }

  /** จบการคาลิเบรต คืนข้อความสรุป */
  endCalibration(): string {
    const s = this.calibSamples;
    const mode = this.calibMode;
    this.calibSamples = null;
    this.calibMode = null;
    if (!s || !mode) return 'ไม่มีข้อมูล';
    if (mode === 'reach') {
      // แขนชี้ตรงไปหาคู่ต่อสู้ -> ทิศที่วัดได้ในกรอบกล้องบอกมุมเงยและมุมหันของกล้อง
      const n = this.reachSamples.length;
      if (n < 4) return 'ข้อมูลไม่พอ (ยื่นแขนตรงไปข้างหน้าให้กล้องเห็น)';
      const d = this.reachSamples.reduce((a, b) => a.add(b), new Vector3()).normalize();
      if (d.z < 0.3) return 'แขนไม่ได้ชี้ไปข้างหน้า — ลองใหม่';
      const pitch = Math.atan2(d.y, d.z);
      const yz = Math.hypot(d.y, d.z);
      const yaw = Math.atan2(-d.x, yz);
      this.calib.cameraPitchDeg = clamp((pitch * 180) / Math.PI, -45, 45);
      this.calib.cameraAzimuthDeg = clamp((yaw * 180) / Math.PI, -60, 60);
      return `มุมกล้อง: เงย ${this.calib.cameraPitchDeg.toFixed(0)}° หัน ${this.calib.cameraAzimuthDeg.toFixed(0)}°`;
    }
    const median = (a: number[]) => {
      const b = [...a].sort((x, y) => x - y);
      return b[Math.floor(b.length / 2)] ?? 0;
    };
    if (mode === 'neutral') {
      if (s.head.length < 10) return 'ข้อมูลไม่พอ (มองไม่เห็นผู้เล่น)';
      this.calib.neutralHeadX = median(s.head.map((h) => h[0]));
      this.calib.neutralHeadY = median(s.head.map((h) => h[1]));
      this.calib.neutralShoulderW = median(s.sw);
      this.calib.worldShoulderW = median(s.wsw);
      this.calib.hasNeutral = true;
      const med = (a: number[]) => (a.length ? median(a) : null);
      const gl = med(this.guardSamples.L);
      const gr = med(this.guardSamples.R);
      if (gl !== null && gr !== null) this.calib.guardForward = { L: gl, R: gr };
      // jitter = RMS ของระยะห่างจากค่าเฉลี่ย
      let acc = 0;
      let n = 0;
      for (const k of [0, 1]) {
        const pts = s.wrists.map((w) => w[k]);
        const mean = pts.reduce((a, p) => a.add(p), new Vector3()).multiplyScalar(1 / pts.length);
        for (const p of pts) {
          acc += p.distanceToSquared(mean);
          n++;
        }
      }
      this.calib.wristJitterMm = Math.sqrt(acc / n) * 1000;
      return `ท่าการ์ดปกติ OK (${s.head.length} เฟรม, ข้อมือสั่น ${this.calib.wristJitterMm.toFixed(1)} มม. RMS)`;
    }
    if (s.limbs.L.length < 5) return 'ข้อมูลไม่พอ (ไม่เห็นแขนทั้งสองข้าง — ลองถอยห่างกล้อง)';
    for (const side of ['L', 'R'] as Side[]) {
      // ใช้ percentile สูง: ตอนกางแขนตรงความยาวที่วัดได้ควรยาวที่สุด
      const up = s.limbs[side].map((x) => x[0]).sort((a, b) => a - b);
      const fo = s.limbs[side].map((x) => x[1]).sort((a, b) => a - b);
      const p = (a: number[]) => a[Math.floor(a.length * 0.8)];
      this.calib.upperLen[side] = clamp(p(up), 0.18, 0.42);
      this.calib.foreLen[side] = clamp(p(fo), 0.16, 0.4);
      this.prevDepth[side] = { el: null, wr: null };
    }
    // แขนสองข้างยาวเท่ากัน: ข้างที่อยู่ไกลกล้อง (โดยเฉพาะตอนตั้งกล้องเฉียง) จะดูสั้นกว่าจริง -> ใช้ค่าที่ยาวกว่า
    // แล้วจำกัดให้อยู่ในสัดส่วนร่างกายปกติเทียบกับความกว้างไหล่ (กันกรณีมือหลุดขอบภาพตอนท่า T)
    const sw = this.calib.worldShoulderW;
    const up = clamp(Math.max(this.calib.upperLen.L, this.calib.upperLen.R), 0.75 * sw, 1.05 * sw);
    const fo = clamp(Math.max(this.calib.foreLen.L, this.calib.foreLen.R), 0.65 * sw, 0.95 * sw);
    this.calib.upperLen = { L: up, R: up };
    this.calib.foreLen = { L: fo, R: fo };
    this.calib.hasLimbs = true;
    const c = this.calib;
    return `ความยาวแขน ซ้าย ${(c.upperLen.L * 100).toFixed(0)}+${(c.foreLen.L * 100).toFixed(0)} ซม. / ขวา ${(c.upperLen.R * 100).toFixed(0)}+${(c.foreLen.R * 100).toFixed(0)} ซม.`;
  }

  reset() {
    this.worldF.reset();
    this.imageF.reset();
    this.handF.L.reset();
    this.handF.R.reset();
  }
}

/**
 * กล้องเดียวประเมินความลึก (แกนเข้าหากล้อง) ได้แย่ที่สุด — โดยเฉพาะตอนต่อยตรงเข้าหากล้อง
 * ใช้ความยาวท่อนแขนที่รู้แล้ว: |dz| = sqrt(L² - dx² - dy²) และใช้เครื่องหมายจากโมเดล
 * (ถ้าโมเดลไม่แน่ใจ ให้เอนไปทางด้านหน้า เพราะในมวยแขนแทบไม่ไปด้านหลังลำตัว)
 */
export function refineDepth(v: Vector3, len: number) {
  const planar2 = v.x * v.x + v.y * v.y;
  const l2 = len * len;
  if (planar2 >= l2) return v;
  const dz = Math.sqrt(l2 - planar2);
  if (Math.abs(v.z) >= dz) return v;
  const sign = v.z < -0.03 ? -1 : 1;
  v.z = lerp(v.z, sign * dz, 0.7);
  return v;
}

/**
 * หาความลึก z ของข้อต่อบนรังสีจากกล้อง (ผ่านพิกเซลที่เห็น) ที่ห่างจากข้อต่อแม่ Q เท่ากับความยาวท่อน L
 * จุดบนรังสี: P(z) = (ax(D−z), ay(D−z), z) — แก้สมการกำลังสองได้ 2 คำตอบ (หน้า/หลัง)
 * เลือกคำตอบที่ใกล้ค่าที่ MediaPipe เดา + ต่อเนื่องกับเฟรมก่อน (กันกระโดดสลับหน้า-หลัง)
 */
export function solveRayDepth(
  ray: [number, number],
  D: number,
  Q: Vector3,
  L: number,
  hintZ: number,
  prevZ: number | null,
  preferForward = false,
): number {
  const [ax, ay] = ray;
  const a = ax * ax + ay * ay + 1;
  const b = -2 * (ax * Q.x + ay * Q.y + (D - Q.z));
  const c = Q.x * Q.x + Q.y * Q.y + (D - Q.z) * (D - Q.z) - L * L;
  const disc = b * b - 4 * a * c;
  if (disc <= 0) {
    // ท่อนแขนสั้นกว่าระยะในภาพ (ความยาวคาลิเบรตคลาดเคลื่อน): ใช้จุดที่ใกล้ที่สุด
    return D - -b / (2 * a);
  }
  const sq = Math.sqrt(disc);
  const z1 = D - (-b - sq) / (2 * a);
  const z2 = D - (-b + sq) / (2 * a);
  // เลือกคำตอบที่ใกล้ค่าที่โมเดลเดา (เอนไปข้างหน้าเล็กน้อย) และต่อเนื่องกับเฟรมก่อน
  // ส่วนกรณีกำปั้นไปอยู่หลังลำตัว จัดการด้วย enforceFistInFront
  if (preferForward) return Math.max(z1, z2);
  const hint = hintZ + 0.03;
  const score = (z: number) => Math.abs(z - hint) + (prevZ === null ? 0 : 0.6 * Math.abs(z - prevZ));
  return score(z1) <= score(z2) ? z1 : z2;
}

/** ถ้ากำปั้น (ไหล่+u+f) อยู่หลังแนวไหล่ ให้สะท้อนแกนลึกของปลายแขน/ต้นแขนกลับมาด้านหน้า */
/** สัดส่วนแขนของตัวละคร (ไหล่->ศอก, ศอก->นวม) */
const CH_UPPER = 0.29;
const CH_FORE = 0.32;

/**
 * แปลงระยะไปข้างหน้าของนวม: การ์ดของผู้เล่น (gPlayer) -> การ์ดตัวละคร (gChar), แขนเหยียดสุด (reach) -> reach
 * ช่วงหลังการ์ด (ดึงมือเข้าตัว) สเกลตามสัดส่วน
 */
export function remapForward(z: number, gPlayer: number, gChar: number, reach: number) {
  // จำกัดการขยาย (ไม่เกิน ~2 เท่า) เพื่อไม่ขยายสัญญาณสั่นจนเกิดหมัดผี
  const gp = clamp(gPlayer, 0.02, reach - 0.22);
  if (z >= gp) return gChar + ((z - gp) * (reach - gChar)) / (reach - gp);
  return z <= 0 ? z : (z * gChar) / gp;
}

export function enforceFistInFront(u: Vector3, f: Vector3) {
  if (u.z + f.z >= -0.04) return;
  if (f.z < 0) f.z = -f.z;
  if (u.z + f.z < -0.04 && u.z < 0) u.z = -u.z * 0.5;
}

const MIRROR_PAIRS: [number, number][] = [
  [1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16], [17, 18], [19, 20],
  [21, 22], [23, 24], [25, 26], [27, 28], [29, 30], [31, 32],
];
const MIRROR_MAP = (() => {
  const m = Array.from({ length: 33 }, (_, i) => i);
  for (const [a, b] of MIRROR_PAIRS) {
    m[a] = b;
    m[b] = a;
  }
  return m;
})();

/** กลับภาพซ้าย-ขวา: สลับ landmark ซ้าย/ขวา และกลับแกน x */
export function mirrorFrame(f: TrackingFrame): TrackingFrame {
  const flipW = (a: P3[]) => a.map((p) => ({ ...p, x: -p.x }));
  const flipI = (a: P3[]) => a.map((p) => ({ ...p, x: 1 - p.x }));
  const remap = (a: P3[]) => MIRROR_MAP.map((j) => a[j]);
  return {
    ...f,
    world: f.world ? remap(flipW(f.world)) : null,
    image: f.image ? remap(flipI(f.image)) : null,
    hands: f.hands.map((h) => ({ ...h, side: h.side === 'L' ? 'R' : 'L', world: flipW(h.world), image: flipI(h.image) })),
  };
}
