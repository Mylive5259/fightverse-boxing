import { Vector3 } from 'three';
import { DIM } from '../character/boxerRig';
import { clamp } from '../core/math';
import { SIDES, type Side } from '../core/types';
import type { Fighter } from './fighter';
import { isPunch, type ActionEvent } from './actionDetector';

export interface HitEvent {
  attacker: Fighter;
  defender: Fighter;
  side: Side;
  zone: 'head' | 'body';
  blocked: boolean;
  damage: number;
  speed: number;
  point: Vector3;
  knockdown: boolean;
  ko: boolean;
}

export interface CombatTuning {
  minHitSpeed: number; // m/s ความเร็วนวมขั้นต่ำที่นับเป็นหมัด
  baseDamage: number;
  blockFactor: number;
  stunToKnockdown: number;
  damageScale: number; // ปรับตามความยาก
}

export const DEFAULT_TUNING: CombatTuning = {
  minHitSpeed: 1.3,
  baseDamage: 7,
  blockFactor: 0.15,
  stunToKnockdown: 30,
  damageScale: 1,
};

const STAMINA_COST: Record<string, number> = { jab: 3, cross: 5, hookL: 6, hookR: 6, upperL: 6, upperR: 6 };

/** ระยะจากจุด p ถึงส่วนของเส้นตรง ab */
function segDist(p: Vector3, a: Vector3, b: Vector3) {
  const ab = b.clone().sub(a);
  const t = clamp(p.clone().sub(a).dot(ab) / Math.max(ab.lengthSq(), 1e-9), 0, 1);
  return a.clone().addScaledVector(ab, t).distanceTo(p);
}

/**
 * ระบบต่อสู้ที่อิงฟิสิกส์ของตำแหน่งนวมจริง:
 * หมัดจะโดนก็ต่อเมื่อนวม (ที่ขยับตามแขนผู้เล่น) ไปถึงศีรษะ/ลำตัวของคู่ต่อสู้จริง
 * ถ้านวม/ปลายแขนของฝ่ายรับขวางอยู่ = บล็อก, ถ้าฝ่ายรับ slip/duck หลบพ้น = พลาด
 */
export class CombatSystem {
  tuning: CombatTuning = { ...DEFAULT_TUNING };
  onHit: ((h: HitEvent) => void) | null = null;

  /** บันทึกการออกหมัด (หักสแตมินา, นับสถิติ) จากผลตรวจจับท่า */
  registerActions(f: Fighter, events: ActionEvent[]) {
    for (const e of events) {
      if (!isPunch(e.type)) continue;
      f.stats.punchesThrown++;
      f.spend(STAMINA_COST[e.type] ?? 4);
    }
  }

  step(a: Fighter, b: Fighter) {
    this.checkGloves(a, b);
    this.checkGloves(b, a);
  }

  private checkGloves(att: Fighter, def: Fighter) {
    if (att.status !== 'active') return;
    const rigA = att.rig;
    const rigD = def.rig;
    const head = rigD.headPos();
    const body = rigD.bodyPos();
    for (const s of SIDES) {
      const g = rigA.glovePos(s);
      const v = rigA.gloveVel[s];
      const sh = rigA.shoulderPos(s);
      // ดึงนวมกลับมาใกล้ตัวแล้ว -> พร้อมต่อยใหม่
      if (!att.armed[s]) {
        if (g.distanceTo(sh) < 0.36 || v.dot(rigA.forward()) < -0.6) att.armed[s] = true;
        continue;
      }
      if (def.status !== 'active') continue;
      const toHead = head.clone().sub(g);
      const toBody = body.clone().sub(g);
      const headHit = toHead.length() < DIM.headR + DIM.gloveR + 0.01;
      const bodyHit = !headHit && toBody.length() < 0.19 + DIM.gloveR;

      // บล็อก: นวมพุ่งไปทางศีรษะ/ลำตัว แต่ไปชนนวมหรือปลายแขนของฝ่ายรับก่อน
      let blocked = false;
      let blockZone: 'head' | 'body' = 'head';
      if (!headHit && !bodyHit) {
        const towardHead = v.dot(toHead.clone().normalize());
        const towardBody = v.dot(toBody.clone().normalize());
        if (Math.max(towardHead, towardBody) < this.tuning.minHitSpeed) continue;
        for (const ds of SIDES) {
          const dg = rigD.glovePos(ds);
          const elbow = rigD.fore[ds].getWorldPosition(new Vector3());
          const contact = dg.distanceTo(g) < DIM.gloveR * 2 + 0.01 || segDist(g, elbow, dg) < DIM.gloveR + 0.045;
          // นวม/แขนฝ่ายรับต้องอยู่ระหว่างนวมผู้โจมตีกับเป้า
          if (contact && dg.distanceTo(head) < toHead.length() + 0.05) {
            blocked = true;
            blockZone = towardHead >= towardBody ? 'head' : 'body';
          }
        }
        if (!blocked) continue;
      }
      const zone = blocked ? blockZone : headHit ? 'head' : 'body';
      const n = (zone === 'head' ? toHead : toBody).normalize();
      const speed = v.dot(n);
      if (speed < this.tuning.minHitSpeed) continue;
      att.armed[s] = false;
      const speedF = clamp(speed / 4, 0.4, 1.6);
      let dmg = this.tuning.baseDamage * speedF * att.powerFactor() * (zone === 'head' ? 1 : 0.7) * this.tuning.damageScale * att.damageMult;
      if (blocked) {
        dmg *= this.tuning.blockFactor;
        def.spend(4 * speedF);
        att.stats.punchesBlocked++;
      } else {
        att.stats.punchesLanded++;
        if (zone === 'head') def.stats.stun += dmg;
        else def.spend(dmg * 0.8); // หมัดลำตัวบั่นทอนสแตมินา
      }
      def.stats.health = Math.max(0, def.stats.health - dmg);
      att.stats.damageDealt += dmg;
      let knockdown = false;
      let ko = false;
      if (def.stats.health <= 0) {
        ko = true;
        def.status = 'ko';
      } else if (!blocked && def.stats.stun > this.tuning.stunToKnockdown) {
        knockdown = true;
        def.status = 'down';
        def.stats.stun = 0;
        def.stats.knockdownsThisRound++;
        def.stats.knockdownsTotal++;
      }
      if (!blocked) rigD.hitFlash();
      this.onHit?.({ attacker: att, defender: def, side: s, zone, blocked, damage: dmg, speed, point: g.clone(), knockdown, ko });
    }
  }
}
