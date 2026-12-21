import {
  CapsuleGeometry,
  Matrix4,
  Color,
  Euler,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  SphereGeometry,
  BoxGeometry,
  CylinderGeometry,
  Vector3,
} from 'three';
import { clamp, quatFromBasisPair } from '../core/math';
import type { ArmTarget, PoseTarget, Side } from '../core/types';
import { solveArmIK } from '../retarget/armIK';

/** ทรงกลมที่นวมทะลุผ่านไม่ได้ (ศีรษะ/ลำตัว/นวมของคู่ต่อสู้) */
export interface Obstacle {
  c: Vector3;
  r: number;
}

/**
 * นักมวยแบบ procedural (สร้างจากโค้ดทั้งหมด ไม่ใช้โมเดล/แอนิเมชันสำเร็จรูป)
 * ทุก bone มี rest rotation = identity ใน root space; แขนขาท่า rest ชี้ลง (0,-1,0)
 * root หันหน้า +Z, ซ้ายของตัวละคร = +X
 */
export interface BoxerLook {
  skin: number;
  shorts: number;
  gloves: number;
  trim: number;
  shoes: number;
}

export const DIM = {
  hipH: 0.93,
  spine: 0.13,
  chest: 0.2,
  neck: 0.2,
  shoulderX: 0.19,
  shoulderY: 0.16,
  upper: 0.29,
  fore: 0.26,
  handToGlove: 0.06,
  gloveR: 0.07,
  hipX: 0.1,
  thigh: 0.45,
  shin: 0.44,
  headR: 0.11,
};

const DOWN = new Vector3(0, -1, 0);
const REST_BEND = new Vector3(-1, 0, 0);
const FWD = new Vector3(0, 0, 1);

export class BoxerRig {
  readonly root = new Group();
  readonly hips = new Object3D();
  readonly spine = new Object3D();
  readonly chest = new Object3D();
  readonly neck = new Object3D();
  readonly head = new Object3D();
  readonly upper: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  readonly fore: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  readonly hand: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  readonly glove: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  readonly thigh: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  readonly shin: Record<Side, Object3D> = { L: new Object3D(), R: new Object3D() };
  /** ตำแหน่งเท้า (ข้อเท้า) ใน root space — ยืนท่ามวยอยู่กับที่ ไม่มีการเดิน */
  feet: Record<Side, Vector3>;
  /** 0 = ท่าปกติ, 1 = ล้มลง (ใช้ตอน knockdown) */
  downAmount = 0;
  /** ความเร็วในการไล่ท่า (1/s) — สูง = หน่วงน้อย */
  followRate = 40;
  private glovePrev: Record<Side, Vector3> = { L: new Vector3(), R: new Vector3() };
  readonly gloveVel: Record<Side, Vector3> = { L: new Vector3(), R: new Vector3() };
  private materials: MeshStandardMaterial[] = [];
  private flash = 0;

  constructor(
    look: BoxerLook,
    readonly stance: 'orthodox' | 'southpaw' = 'orthodox',
  ) {
    const lead: Side = stance === 'orthodox' ? 'L' : 'R';
    const rear: Side = lead === 'L' ? 'R' : 'L';
    const sx = (s: Side) => (s === 'L' ? 1 : -1);
    this.feet = {
      [lead]: new Vector3(sx(lead) * 0.13, 0.08, 0.2),
      [rear]: new Vector3(sx(rear) * 0.17, 0.08, -0.2),
    } as Record<Side, Vector3>;

    this.root.add(this.hips);
    this.hips.position.set(0, DIM.hipH, 0);
    this.hips.add(this.spine);
    this.spine.position.set(0, 0.1, 0);
    this.spine.add(this.chest);
    this.chest.position.set(0, DIM.spine, 0);
    this.chest.add(this.neck);
    this.neck.position.set(0, DIM.chest + 0.02, 0);
    this.neck.add(this.head);
    this.head.position.set(0, 0.07, 0);
    for (const s of ['L', 'R'] as Side[]) {
      this.chest.add(this.upper[s]);
      this.upper[s].position.set(sx(s) * DIM.shoulderX, DIM.shoulderY, 0);
      this.upper[s].add(this.fore[s]);
      this.fore[s].position.set(0, -DIM.upper, 0);
      this.fore[s].add(this.hand[s]);
      this.hand[s].position.set(0, -DIM.fore, 0);
      this.hand[s].add(this.glove[s]);
      this.glove[s].position.set(0, -DIM.handToGlove, 0);
      this.hips.add(this.thigh[s]);
      this.thigh[s].position.set(sx(s) * DIM.hipX, -0.04, 0);
      this.thigh[s].add(this.shin[s]);
      this.shin[s].position.set(0, -DIM.thigh, 0);
    }
    this.buildMeshes(look);
    this.root.updateMatrixWorld(true);
    for (const s of ['L', 'R'] as Side[]) this.glove[s].getWorldPosition(this.glovePrev[s]);
  }

  private mat(color: number, rough = 0.6) {
    const m = new MeshStandardMaterial({ color, roughness: rough, metalness: 0.0 });
    this.materials.push(m);
    return m;
  }

  private buildMeshes(look: BoxerLook) {
    const skin = this.mat(look.skin, 0.55);
    const shorts = this.mat(look.shorts, 0.7);
    const gloves = this.mat(look.gloves, 0.35);
    const trim = this.mat(look.trim, 0.5);
    const shoes = this.mat(look.shoes, 0.6);
    const add = (parent: Object3D, mesh: Mesh, shadow = true) => {
      mesh.castShadow = shadow;
      parent.add(mesh);
      return mesh;
    };
    const limb = (parent: Object3D, len: number, r: number, m: MeshStandardMaterial) => {
      const mesh = new Mesh(new CapsuleGeometry(r, Math.max(len - 2 * r, 0.01), 4, 10), m);
      mesh.position.set(0, -len / 2, 0);
      return add(parent, mesh);
    };
    // ลำตัว
    const pelvis = add(this.hips, new Mesh(new CylinderGeometry(0.15, 0.16, 0.22, 14), shorts));
    pelvis.position.set(0, 0.02, 0);
    pelvis.scale.set(1.05, 1, 0.75);
    const belt = add(this.hips, new Mesh(new CylinderGeometry(0.155, 0.155, 0.05, 14), trim));
    belt.position.set(0, 0.14, 0);
    belt.scale.set(1.05, 1, 0.75);
    const abs = add(this.spine, new Mesh(new CapsuleGeometry(0.13, 0.1, 4, 12), skin));
    abs.position.set(0, 0.08, 0);
    abs.scale.set(1.05, 1, 0.75);
    const torso = add(this.chest, new Mesh(new CapsuleGeometry(0.15, 0.12, 4, 12), skin));
    torso.position.set(0, 0.11, 0);
    torso.scale.set(1.3, 1, 0.75);
    const neckM = add(this.neck, new Mesh(new CylinderGeometry(0.05, 0.06, 0.1, 10), skin));
    neckM.position.set(0, 0.0, 0);
    const headM = add(this.head, new Mesh(new SphereGeometry(DIM.headR, 16, 12), skin));
    headM.position.set(0, 0.1, 0.0);
    headM.scale.set(0.9, 1.08, 1);
    const hair = add(this.head, new Mesh(new SphereGeometry(DIM.headR * 1.02, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.45), this.mat(0x1a1410, 0.9)));
    hair.position.set(0, 0.11, -0.01);
    hair.scale.set(0.92, 1.08, 1.02);
    // ตา (บอกทิศหน้า)
    for (const ex of [-0.035, 0.035]) {
      const eye = add(this.head, new Mesh(new SphereGeometry(0.012, 6, 6), this.mat(0x111111)), false);
      eye.position.set(ex, 0.12, DIM.headR * 0.93);
    }
    for (const s of ['L', 'R'] as Side[]) {
      const sh = add(this.upper[s], new Mesh(new SphereGeometry(0.075, 10, 8), skin));
      sh.position.set(0, -0.01, 0);
      limb(this.upper[s], DIM.upper, 0.058, skin);
      limb(this.fore[s], DIM.fore, 0.05, skin);
      const g = add(this.glove[s], new Mesh(new SphereGeometry(DIM.gloveR, 14, 10), gloves));
      g.scale.set(0.95, 1.2, 1.05);
      const thumb = add(this.glove[s], new Mesh(new SphereGeometry(0.03, 8, 6), gloves));
      thumb.position.set(0, 0.02, 0.06);
      const cuff = add(this.hand[s], new Mesh(new CylinderGeometry(0.056, 0.058, 0.07, 12), trim));
      cuff.position.set(0, 0.0, 0);
      const leg = limb(this.thigh[s], DIM.thigh, 0.075, skin);
      leg.scale.set(1, 1, 1);
      const trunkLeg = add(this.thigh[s], new Mesh(new CylinderGeometry(0.095, 0.085, 0.22, 12), shorts));
      trunkLeg.position.set(0, -0.08, 0);
      limb(this.shin[s], DIM.shin, 0.058, skin);
      const shoe = add(this.shin[s], new Mesh(new BoxGeometry(0.1, 0.09, 0.24), shoes));
      shoe.position.set(0, -DIM.shin - 0.03, 0.05);
    }
  }

  /** แสงกะพริบตอนโดนหมัด */
  hitFlash() {
    this.flash = 1;
  }

  // ---------- ใช้ท่าเป้าหมายกับโครงกระดูก (Live Retargeting) ----------
  private tq = new Quaternion();
  private q1 = new Quaternion();
  private q2 = new Quaternion();
  private worldQ = new Map<Object3D, Quaternion>();

  apply(pose: PoseTarget, dt: number) {
    const a = dt <= 0 ? 1 : 1 - Math.exp(-dt * this.followRate);
    const rs = (o: Object3D, rootQ: Quaternion, parentRootQ: Quaternion) => {
      // local = parent^-1 * target (ทั้งคู่อยู่ใน root space)
      this.tq.copy(parentRootQ).invert().multiply(rootQ);
      o.quaternion.slerp(this.tq, a);
      this.worldQ.set(o, rootQ.clone());
    };

    const off = pose.torsoOffset;
    const down = this.downAmount;
    // duck: สะโพกลง ~90% (เข่างอด้วย IK) ที่เหลือมาจากการก้มอก
    // off.z = ทิ้งน้ำหนักไปข้างหน้าตอนต่อย (เท้ายังอยู่กับที่ด้วย IK — ไม่ใช่การเดิน)
    this.hips.position.set(off.x * 0.3, DIM.hipH + Math.min(0, off.y) * 0.9 - down * 0.55, -down * 0.25 + clamp(off.z, -0.1, 0.22) * 0.6);
    const chestE = new Euler().setFromQuaternion(pose.chest, 'YXZ');
    const hipsQ = new Quaternion().setFromEuler(new Euler(-down * 0.4, chestE.y * 0.45, 0, 'YXZ'));
    // slip: เอียงกระดูกสันหลังให้ศีรษะเลื่อนไปข้างตามที่ผู้เล่นทำ
    const spineLen = 0.5; // ระยะจากจุดหมุนกระดูกสันหลังถึงศีรษะโดยประมาณ
    const roll = -Math.asin(clamp(off.x / spineLen, -0.85, 0.85));
    const lean = clamp(off.z, 0, 0.22) * 1.2; // ก้มลำตัวไปหน้าตามน้ำหนักที่ทิ้ง
    const spineQ = hipsQ.clone().multiply(new Quaternion().setFromEuler(new Euler(down * 0.5 + lean, 0, roll * 0.5, 'YXZ')));
    // อก: yaw/pitch จากผู้เล่น, การเอียงข้าง (roll) ส่วนใหญ่มาจากระยะ slip เพื่อให้ศีรษะเลื่อนตรงกับผู้เล่นจริง
    const chestQ = new Quaternion().setFromEuler(new Euler(chestE.x, chestE.y, roll + 0.3 * (chestE.z - roll), 'YXZ'));
    if (down > 0) chestQ.slerp(spineQ, down);
    const identity = new Quaternion();
    rs(this.hips, hipsQ, identity);
    rs(this.spine, spineQ, hipsQ);
    rs(this.chest, chestQ, spineQ);
    rs(this.neck, chestQ, chestQ);
    rs(this.head, pose.head, chestQ);

    for (const s of ['L', 'R'] as Side[]) {
      const arm = pose.arms[s];
      const upQ = quatFromBasisPair(DOWN, REST_BEND, arm.upper, arm.bendAxis, this.q1);
      const foQ = quatFromBasisPair(DOWN, REST_BEND, arm.fore, arm.bendAxis, this.q2);
      rs(this.upper[s], upQ, chestQ);
      rs(this.fore[s], foQ, upQ);
      let hQ = foQ.clone();
      if (arm.hand) {
        // จำกัดการหักข้อมือ
        const rel = foQ.clone().invert().multiply(arm.hand);
        const ang = 2 * Math.acos(clamp(Math.abs(rel.w), -1, 1));
        if (ang > 1.2) rel.slerp(new Quaternion(), 1 - 1.2 / ang);
        hQ = foQ.clone().multiply(rel);
      }
      rs(this.hand[s], hQ, foQ);
    }

    this.root.updateMatrixWorld(true);
    this.solveLegs();
    this.root.updateMatrixWorld(true);

    for (const s of ['L', 'R'] as Side[]) {
      const p = this.glove[s].getWorldPosition(new Vector3());
      if (dt > 0) this.gloveVel[s].subVectors(p, this.glovePrev[s]).divideScalar(dt);
      this.glovePrev[s].copy(p);
    }
    if (this.flash > 0) {
      this.flash = Math.max(0, this.flash - dt * 5);
      for (const m of this.materials) m.emissive = new Color(0xff2a00).multiplyScalar(this.flash * 0.35);
    }
  }

  /** Two-bone IK ให้เท้าอยู่กับที่ (ยืนนิ่ง ไม่เดิน) เข่างอตามการย่อตัว */
  private solveLegs() {
    const hipsInv = this.root.matrixWorld.clone().invert();
    const hipsRootQ = this.worldQ.get(this.hips) ?? new Quaternion();
    for (const s of ['L', 'R'] as Side[]) {
      const hipW = this.thigh[s].getWorldPosition(new Vector3());
      const hip = hipW.applyMatrix4(hipsInv); // root space
      const foot = this.feet[s].clone();
      if (this.downAmount > 0) foot.z += this.downAmount * 0.15;
      const L1 = DIM.thigh;
      const L2 = DIM.shin;
      const toFoot = new Vector3().subVectors(foot, hip);
      const d = clamp(toFoot.length(), 0.05, L1 + L2 - 1e-4);
      const dir = toFoot.normalize();
      // มุมที่สะโพกจากกฎ cos
      const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
      const A = Math.acos(cosA);
      // เข่าชี้ไปด้านหน้า
      const pole = FWD.clone().addScaledVector(dir, -FWD.dot(dir)).normalize();
      const kneeDir = dir.clone().multiplyScalar(Math.cos(A)).addScaledVector(pole, Math.sin(A)).normalize();
      const knee = hip.clone().addScaledVector(kneeDir, L1);
      const shinDir = new Vector3().subVectors(foot.clone().sub(hip).normalize().multiplyScalar(d).add(hip), knee).normalize();
      const thighQ = quatFromBasisPair(DOWN, FWD, kneeDir, pole);
      const shinQ = quatFromBasisPair(DOWN, FWD, shinDir, pole);
      this.thigh[s].quaternion.copy(hipsRootQ.clone().invert().multiply(thighQ));
      this.shin[s].quaternion.copy(thighQ.clone().invert().multiply(shinQ));
    }
  }

  /**
   * กันนวมทะลุคู่ต่อสู้: ถ้าเส้นทางจากไหล่ไปถึงนวมชนสิ่งกีดขวาง ให้หยุดนวมที่ผิวสัมผัส
   * แล้วแก้ IK แขนใหม่ (ใช้หลังคำนวณการโดนแล้ว เพื่อการแสดงผลเท่านั้น)
   */
  constrainGloves(obstacles: Obstacle[]) {
    const inv = new Matrix4().copy(this.root.matrixWorld).invert();
    const rootQinv = this.root.getWorldQuaternion(new Quaternion()).invert();
    let changed = false;
    for (const s of ['L', 'R'] as Side[]) {
      const sh = this.shoulderPos(s);
      const g = this.glovePos(s);
      const dir = g.clone().sub(sh);
      const len = dir.length();
      if (len < 1e-4) continue;
      dir.divideScalar(len);
      let tHit = len;
      for (const o of obstacles) {
        const R = o.r + DIM.gloveR;
        const m = sh.clone().sub(o.c);
        const c = m.lengthSq() - R * R;
        if (c < 0) continue; // ไหล่อยู่ในสิ่งกีดขวางเอง: ข้าม
        const b = m.dot(dir);
        const disc = b * b - c;
        if (disc < 0) continue;
        const t = -b - Math.sqrt(disc);
        if (t >= 0 && t < tHit) tHit = t;
      }
      if (tHit >= len - 1e-3) continue;
      const target = sh.clone().addScaledVector(dir, Math.max(tHit, 0.12));
      const elbow = this.fore[s].getWorldPosition(new Vector3());
      const pole = elbow.sub(sh.clone().lerp(g, 0.5)).applyQuaternion(rootQinv);
      const arm: ArmTarget = { upper: new Vector3(), fore: new Vector3(), bendAxis: new Vector3(), hand: null };
      solveArmIK(sh.clone().applyMatrix4(inv), target.applyMatrix4(inv), pole, DIM.upper, DIM.fore + DIM.handToGlove, arm);
      const chestQ = rootQinv.clone().multiply(this.chest.getWorldQuaternion(new Quaternion()));
      const upQ = quatFromBasisPair(DOWN, REST_BEND, arm.upper, arm.bendAxis);
      const foQ = quatFromBasisPair(DOWN, REST_BEND, arm.fore, arm.bendAxis);
      this.upper[s].quaternion.copy(chestQ.invert().multiply(upQ));
      this.fore[s].quaternion.copy(upQ.clone().invert().multiply(foQ));
      changed = true;
      this.root.updateMatrixWorld(true);
    }
    return changed;
  }

  /** สิ่งกีดขวางของตัวนี้ (ให้คู่ต่อสู้ใช้) */
  obstacles(): Obstacle[] {
    return [
      { c: this.headPos(), r: DIM.headR + 0.01 },
      { c: this.bodyPos(), r: 0.17 },
      { c: this.glovePos('L'), r: DIM.gloveR },
      { c: this.glovePos('R'), r: DIM.gloveR },
    ];
  }

  // ---------- ตำแหน่งสำหรับระบบต่อสู้ (world space) ----------
  glovePos(s: Side, out = new Vector3()) {
    return this.glove[s].getWorldPosition(out);
  }
  headPos(out = new Vector3()) {
    return this.head.localToWorld(out.set(0, 0.1, 0));
  }
  bodyPos(out = new Vector3()) {
    return this.chest.localToWorld(out.set(0, 0.06, 0.05));
  }
  shoulderPos(s: Side, out = new Vector3()) {
    return this.upper[s].getWorldPosition(out);
  }
  /** ทิศหน้าของตัวละคร (world) */
  forward(out = new Vector3()) {
    return out.set(0, 0, 1).applyQuaternion(this.root.quaternion);
  }
}
