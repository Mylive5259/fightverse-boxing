import type { BoxerRig } from '../character/boxerRig';
import type { ActionDetector } from './actionDetector';

export type FighterStatus = 'active' | 'down' | 'ko';

export interface FighterStats {
  health: number;
  stamina: number;
  stun: number;
  knockdownsThisRound: number;
  knockdownsTotal: number;
  punchesThrown: number;
  punchesLanded: number;
  punchesBlocked: number;
  damageDealt: number;
}

/** ข้อมูลสถานะของนักมวยหนึ่งคน (Health / Stamina / Knockdown / KO) */
export class Fighter {
  status: FighterStatus = 'active';
  stats: FighterStats = Fighter.freshStats();
  /** เวลาที่ไม่ได้ออกหมัด (ใช้ฟื้นสแตมินา) */
  private restT = 0;
  /** นวมพร้อมสร้างความเสียหายหรือไม่ (ต้องดึงกลับก่อนจึงต่อยซ้ำได้) */
  armed = { L: true, R: true };
  downTimer = 0;
  /** ตัวคูณความแรงหมัด (ใช้ปรับความยากของ AI) */
  damageMult = 1;

  constructor(
    readonly name: string,
    readonly rig: BoxerRig,
    readonly detector: ActionDetector,
  ) {}

  static freshStats(): FighterStats {
    return {
      health: 100,
      stamina: 100,
      stun: 0,
      knockdownsThisRound: 0,
      knockdownsTotal: 0,
      punchesThrown: 0,
      punchesLanded: 0,
      punchesBlocked: 0,
      damageDealt: 0,
    };
  }

  /** ต้นทุนสแตมินาเมื่อออกหมัด */
  spend(amount: number) {
    this.stats.stamina = Math.max(0, this.stats.stamina - amount);
    this.restT = 0;
  }

  tick(dt: number) {
    this.restT += dt;
    // ฟื้นสแตมินาเมื่อไม่ได้ต่อย; ฟื้นช้าลงเมื่อพลังชีวิตน้อย
    const regen = this.restT > 0.6 ? 9 * (0.5 + 0.5 * (this.stats.health / 100)) : 1.5;
    this.stats.stamina = Math.min(100, this.stats.stamina + regen * dt);
    this.stats.stun = Math.max(0, this.stats.stun - 7 * dt);
  }

  /** ตัวคูณแรงหมัดตามสแตมินา (เหนื่อย = หมัดเบา) */
  powerFactor() {
    return 0.45 + 0.55 * (this.stats.stamina / 100);
  }
}
