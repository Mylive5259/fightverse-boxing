import { Fighter } from '../combat/fighter';
import type { HitEvent } from '../combat/combatSystem';

export type MatchPhase = 'intro' | 'fight' | 'knockdown' | 'break' | 'over';

export interface MatchConfig {
  rounds: number;
  roundSec: number;
  breakSec: number;
  /** จำนวนครั้งที่ล้มในยกเดียวแล้วถือว่าแพ้ TKO */
  maxKnockdownsPerRound: number;
}

export const DEFAULT_MATCH: MatchConfig = { rounds: 3, roundSec: 90, breakSec: 20, maxKnockdownsPerRound: 3 };

export interface MatchResult {
  winner: Fighter | null;
  method: 'KO' | 'TKO' | 'Decision' | 'Draw';
  round: number;
  scores?: [number, number];
}

/**
 * กติกาการแข่ง: Round Timer, นับ 10 เมื่อล้ม, KO / TKO / คะแนน
 * ผู้เล่นลุกจากการล้มได้โดย "ยกการ์ดค้างไว้" (ใช้การเคลื่อนไหวจริง ไม่ใช่กดปุ่ม)
 */
export class Match {
  phase: MatchPhase = 'intro';
  round = 1;
  timeLeft: number;
  phaseT = 3;
  count = 0;
  downed: Fighter | null = null;
  result: MatchResult | null = null;
  private aiGetUpAt = 0;
  onMessage: ((text: string, big?: boolean) => void) | null = null;
  roundDamage: [number, number][] = [];

  constructor(
    readonly a: Fighter, // ผู้เล่น
    readonly b: Fighter, // คู่ต่อสู้
    readonly cfg: MatchConfig = DEFAULT_MATCH,
    private isHumanControlled: (f: Fighter) => boolean = (f) => f === a,
  ) {
    this.timeLeft = cfg.roundSec;
  }

  get fightActive() {
    return this.phase === 'fight';
  }

  handleHit(h: HitEvent) {
    if (h.ko) this.finish(h.attacker, 'KO');
    else if (h.knockdown) this.startKnockdown(h.defender);
  }

  private startKnockdown(f: Fighter) {
    if (f.stats.knockdownsThisRound >= this.cfg.maxKnockdownsPerRound) {
      f.status = 'ko';
      this.finish(f === this.a ? this.b : this.a, 'TKO');
      return;
    }
    this.phase = 'knockdown';
    this.downed = f;
    this.count = 0;
    this.phaseT = 0;
    // AI: ยิ่งเลือดน้อยยิ่งลุกช้า / อาจไม่ลุก
    const hp = f.stats.health;
    this.aiGetUpAt = hp < 12 && Math.random() < 0.6 ? 99 : 3 + Math.random() * 5 * (1 - hp / 100) + 1;
    this.onMessage?.('KNOCKDOWN!', true);
  }

  update(dt: number) {
    switch (this.phase) {
      case 'intro':
        this.phaseT -= dt;
        if (this.phaseT <= 0) {
          this.phase = 'fight';
          this.onMessage?.(`ROUND ${this.round} — FIGHT!`, true);
        }
        break;
      case 'fight':
        this.timeLeft -= dt;
        this.a.tick(dt);
        this.b.tick(dt);
        if (this.timeLeft <= 0) this.endRound();
        break;
      case 'knockdown': {
        const f = this.downed!;
        this.phaseT += dt;
        const newCount = Math.floor(this.phaseT);
        if (newCount > this.count) {
          this.count = newCount;
          if (this.count <= 10) this.onMessage?.(String(this.count), true);
        }
        f.rig.downAmount = Math.min(1, f.rig.downAmount + dt * 3);
        let up = false;
        if (this.isHumanControlled(f)) {
          // ยกการ์ดค้าง 1.2 วินาทีเพื่อลุก
          up = this.phaseT > 1.5 && f.detector.state.guardHeldMs > 1200;
        } else up = this.phaseT >= this.aiGetUpAt;
        if (up && this.count < 10) {
          f.status = 'active';
          f.stats.health = Math.min(100, f.stats.health + 8);
          f.stats.stamina = Math.max(f.stats.stamina, 40);
          this.phase = 'fight';
          this.downed = null;
          this.onMessage?.('FIGHT!', true);
        } else if (this.count >= 10) {
          f.status = 'ko';
          this.finish(f === this.a ? this.b : this.a, 'KO');
        }
        break;
      }
      case 'break':
        this.phaseT -= dt;
        for (const f of [this.a, this.b]) {
          f.stats.stamina = Math.min(100, f.stats.stamina + 25 * dt);
          f.stats.health = Math.min(100, f.stats.health + 0.6 * dt);
        }
        if (this.phaseT <= 0) {
          this.round++;
          this.timeLeft = this.cfg.roundSec;
          this.a.stats.knockdownsThisRound = 0;
          this.b.stats.knockdownsThisRound = 0;
          this.phase = 'intro';
          this.phaseT = 3;
        }
        break;
      case 'over':
        break;
    }
    // ค่อยๆ ลุกขึ้นในท่าเมื่อกลับมาสู้
    for (const f of [this.a, this.b]) {
      if (f.status === 'active' && f.rig.downAmount > 0) f.rig.downAmount = Math.max(0, f.rig.downAmount - dt * 2);
      if (f.status === 'ko') f.rig.downAmount = Math.min(1, f.rig.downAmount + dt * 3);
    }
  }

  private endRound() {
    this.roundDamage.push([this.a.stats.damageDealt, this.b.stats.damageDealt]);
    if (this.round >= this.cfg.rounds) {
      // ตัดสินคะแนนแบบ 10-point must: ยกละ 10-9 ให้ฝ่ายที่ทำความเสียหายมากกว่า, หัก 1 ต่อการล้ม
      let sa = 0;
      let sb = 0;
      let prev: [number, number] = [0, 0];
      for (const [da, db] of this.roundDamage) {
        const ra = da - prev[0];
        const rb = db - prev[1];
        prev = [da, db];
        if (Math.abs(ra - rb) < 2) {
          sa += 10;
          sb += 10;
        } else if (ra > rb) {
          sa += 10;
          sb += 9;
        } else {
          sa += 9;
          sb += 10;
        }
      }
      sa -= this.a.stats.knockdownsTotal;
      sb -= this.b.stats.knockdownsTotal;
      const winner = sa === sb ? null : sa > sb ? this.a : this.b;
      this.result = { winner, method: winner ? 'Decision' : 'Draw', round: this.round, scores: [sa, sb] };
      this.phase = 'over';
      this.onMessage?.(winner ? `${winner.name} ชนะคะแนน ${Math.max(sa, sb)}-${Math.min(sa, sb)}` : `เสมอ ${sa}-${sb}`, true);
      return;
    }
    this.phase = 'break';
    this.phaseT = this.cfg.breakSec;
    this.onMessage?.(`จบยกที่ ${this.round} — พัก ${this.cfg.breakSec} วินาที`, true);
  }

  private finish(winner: Fighter, method: 'KO' | 'TKO') {
    this.result = { winner, method, round: this.round };
    this.phase = 'over';
    this.onMessage?.(`${method}! ${winner.name} ชนะ`, true);
  }
}
