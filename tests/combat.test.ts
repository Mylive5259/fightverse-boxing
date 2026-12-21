import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BoxerRig } from '../src/character/boxerRig';
import { ActionDetector, type ActionEvent } from '../src/combat/actionDetector';
import { CombatSystem, type HitEvent } from '../src/combat/combatSystem';
import { Fighter } from '../src/combat/fighter';
import { makeRestPose } from '../src/core/types';
import { AIController } from '../src/game/controllers';
import { Match } from '../src/game/match';
import { FIGHT_DISTANCE } from '../src/game/scene';
import { decodePose, encodePose } from '../src/net/protocol';
import { drivePunch, guardPose, look } from './helpers';

function detect(path: (k: number) => Vector3, side: 'L' | 'R', dur = 0.16) {
  const rig = new BoxerRig(look);
  const det = new ActionDetector(rig, 'L');
  const pose = guardPose(rig);
  const ev: ActionEvent[] = [];
  let t = 0;
  // อยู่นิ่ง
  for (let i = 0; i < 10; i++) {
    rig.apply(pose, 1 / 60);
    ev.push(...det.update(pose, (t += 16.7), 1 / 60));
  }
  const start = rig.glovePos(side);
  t = drivePunch(rig, pose, side, (k) => path(k).add(start), dur, (tm, dt) => ev.push(...det.update(pose, tm, dt)), t);
  // ดึงกลับ
  drivePunch(rig, pose, side, (k) => path(1 - k).add(start), 0.2, (tm, dt) => ev.push(...det.update(pose, tm, dt)), t);
  return ev.filter((e) => e.type !== 'guard');
}
const ease = (k: number) => 1 - (1 - k) * (1 - k);

/** เส้นทางแบบพิกัดสัมบูรณ์: เลื่อนไปจุดเริ่มอย่างช้าก่อน (ไม่นับ) แล้วค่อยต่อยเร็ว */
function detectAbs(path: (k: number) => Vector3, side: 'L' | 'R', dur: number, pole: Vector3) {
  const rig = new BoxerRig(look);
  const det = new ActionDetector(rig, 'L');
  const pose = guardPose(rig);
  const ev: ActionEvent[] = [];
  const g0 = rig.glovePos(side);
  let t = drivePunch(rig, pose, side, (k) => g0.clone().lerp(path(0), k), 1.0, (tm, dt) => ev.push(...det.update(pose, tm, dt)), 0, pole);
  t = drivePunch(rig, pose, side, path, dur, (tm, dt) => ev.push(...det.update(pose, tm, dt)), t, pole);
  drivePunch(rig, pose, side, (k) => path(1 - k * 0.5), 0.5, (tm, dt) => ev.push(...det.update(pose, tm, dt)), t, pole);
  return ev.filter((e) => e.type !== 'guard');
}

describe('ตรวจจับหมัดจากการเคลื่อนไหวของนวม', () => {
  it('Jab (มือนำ ตรงไปข้างหน้า)', () => {
    const e = detect((k) => new Vector3(-0.04, -0.05, 0.4 * ease(k)), 'L');
    expect(e.map((x) => x.type)).toEqual(['jab']);
  });
  it('Cross (มือหลัง ตรงไปข้างหน้าเข้ากลาง)', () => {
    const e = detect((k) => new Vector3(0.1 * k, -0.05, 0.45 * ease(k)), 'R');
    expect(e.map((x) => x.type)).toEqual(['cross']);
  });
  // ฮุก: นวมวิ่งเป็นวงโค้งแนวนอนรอบไหล่ที่รัศมี ~0.42 ม. (ศอกงอ ~90°) จากด้านข้างเข้ากลาง
  const hookArc = (side: 'L' | 'R') => (k: number) => {
    const sx = side === 'L' ? 1 : -1;
    const th = (60 - 85 * ease(k)) * (Math.PI / 180);
    return new Vector3(sx * (0.19 + 0.42 * Math.sin(th)), 1.42, 0.42 * Math.cos(th));
  };
  it('Hook ซ้าย (วงโค้งเข้ากลาง ศอกงอ)', () => {
    const e = detectAbs(hookArc('L'), 'L', 0.2, new Vector3(0.6, 0.2, -0.4));
    expect(e.map((x) => x.type)).toEqual(['hookL']);
  });
  it('Hook ขวา', () => {
    const e = detectAbs(hookArc('R'), 'R', 0.2, new Vector3(-0.6, 0.2, -0.4));
    expect(e.map((x) => x.type)).toEqual(['hookR']);
  });
  it('Uppercut ซ้าย/ขวา (ขึ้นด้านบน)', () => {
    const l = detect((k) => new Vector3(-0.05 * k, -0.25 + 0.45 * ease(k), 0.12 * k), 'L', 0.18);
    const r = detect((k) => new Vector3(0.05 * k, -0.25 + 0.45 * ease(k), 0.12 * k), 'R', 0.18);
    expect(l.map((x) => x.type)).toContain('upperL');
    expect(r.map((x) => x.type)).toContain('upperR');
  });
  it('ขยับช้าๆ ไม่นับเป็นหมัด', () => {
    const e = detect((k) => new Vector3(0, 0, 0.3 * k), 'L', 1.5);
    expect(e.length).toBe(0);
  });
  it('การ์ด / slip / duck จากท่าทาง', () => {
    const rig = new BoxerRig(look);
    const det = new ActionDetector(rig, 'L');
    const pose = guardPose(rig);
    const ev: ActionEvent[] = [];
    for (let i = 0; i < 30; i++) {
      rig.apply(pose, 1 / 60);
      ev.push(...det.update(pose, i * 16.7, 1 / 60));
    }
    expect(ev.map((e) => e.type)).toContain('guard');
    pose.torsoOffset.set(0.2, 0, 0);
    ev.push(...det.update(pose, 600, 1 / 60));
    pose.torsoOffset.set(-0.2, 0, 0);
    ev.push(...det.update(pose, 700, 1 / 60));
    pose.torsoOffset.set(0, -0.2, 0);
    ev.push(...det.update(pose, 800, 1 / 60));
    expect(ev.map((e) => e.type)).toEqual(expect.arrayContaining(['slipL', 'slipR', 'duck']));
  });
});

function setupFight(dist = 0.7) {
  // ทดสอบกลไกการชน (ระยะใกล้กว่าในเกม เพราะไม่มีการบิดตัว/ทิ้งน้ำหนักของผู้ช่วยหมัด)
  const p = new BoxerRig(look);
  const c = new BoxerRig(look);
  c.root.position.set(0, 0, dist);
  c.root.rotation.y = Math.PI;
  c.root.updateMatrixWorld(true);
  const ai = new AIController(c, p, 'normal');
  ai.passive = true;
  ai.enabled = false;
  const player = new Fighter('P', p, new ActionDetector(p, 'L'));
  const cpu = new Fighter('C', c, new ActionDetector(c, 'L'));
  const combat = new CombatSystem();
  const hits: HitEvent[] = [];
  combat.onHit = (h) => hits.push(h);
  for (let i = 0; i < 20; i++) c.apply(ai.update(1 / 60), 1 / 60);
  return { p, c, ai, player, cpu, combat, hits };
}

describe('ระบบต่อสู้ (ชนจริงระหว่างนวมกับเป้า)', () => {
  it('หมัดตรงเข้าหน้า: นับโดน, ลดพลังชีวิต', () => {
    const { p, c, player, cpu, combat, hits } = setupFight();
    const pose = guardPose(p);
    // ยกการ์ดของ CPU ออก (แขนห้อย) เพื่อทดสอบหมัดเข้าเต็ม
    const rest = makeRestPose();
    c.apply(rest, 0);
    const head = c.headPos();
    const start = p.glovePos('L');
    drivePunch(p, pose, 'L', (k) => start.clone().lerp(head, ease(k)), 0.12, () => combat.step(player, cpu));
    expect(hits.length).toBe(1);
    expect(hits[0].zone).toBe('head');
    expect(hits[0].blocked).toBe(false);
    expect(cpu.stats.health).toBeLessThan(100);
  });
  it('ฝ่ายรับยกการ์ด: นับเป็นบล็อก ความเสียหายน้อยลงมาก', () => {
    const { p, c, ai, player, cpu, combat, hits } = setupFight();
    ai.enabled = true;
    for (let i = 0; i < 10; i++) c.apply(ai.update(1 / 60), 0); // ท่าการ์ด
    const pose = guardPose(p);
    const head = c.headPos();
    const start = p.glovePos('R');
    drivePunch(p, pose, 'R', (k) => start.clone().lerp(head, ease(k)), 0.12, () => combat.step(player, cpu));
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].blocked).toBe(true);
    expect(hits[0].damage).toBeLessThan(2);
  });
  it('ฝ่ายรับ slip หลบ: หมัดเล็งตำแหน่งเดิมพลาด', () => {
    const { p, c, player, cpu, combat, hits } = setupFight();
    const rest = makeRestPose();
    c.apply(rest, 0);
    const oldHead = c.headPos();
    rest.torsoOffset.set(0.3, 0, 0); // slip
    c.apply(rest, 0);
    expect(c.headPos().distanceTo(oldHead)).toBeGreaterThan(0.18);
    const pose = guardPose(p);
    const start = p.glovePos('L');
    drivePunch(p, pose, 'L', (k) => start.clone().lerp(oldHead, ease(k)), 0.12, () => combat.step(player, cpu));
    expect(hits.length).toBe(0);
  });
  it('หมัดเบาๆ (ช้า) ไม่นับเป็นการโจมตี', () => {
    const { p, c, player, cpu, combat, hits } = setupFight();
    c.apply(makeRestPose(), 0);
    const head = c.headPos();
    const pose = guardPose(p);
    const start = p.glovePos('L');
    drivePunch(p, pose, 'L', (k) => start.clone().lerp(head, k), 2.0, () => combat.step(player, cpu));
    expect(hits.length).toBe(0);
  });
  it('AI ต่อยจริงด้วย IK เข้าหน้าผู้เล่นที่ไม่ป้องกัน (ระยะจริงในเกม)', () => {
    const { p, c, ai, player, cpu, combat, hits } = setupFight(FIGHT_DISTANCE);
    p.apply(makeRestPose(), 0); // ผู้เล่นปล่อยแขน
    ai.enabled = true;
    ai.throwPunch('cross', 'head', 1);
    for (let i = 0; i < 60; i++) {
      c.apply(ai.update(1 / 60), 1 / 60);
      combat.step(player, cpu);
    }
    expect(hits.some((h) => h.defender === player && !h.blocked)).toBe(true);
  });
});

describe('กติกา Match', () => {
  const mk = () => {
    const a = new Fighter('A', new BoxerRig(look), new ActionDetector(new BoxerRig(look)));
    const b = new Fighter('B', new BoxerRig(look), new ActionDetector(new BoxerRig(look)));
    return { a, b, m: new Match(a, b, { rounds: 2, roundSec: 5, breakSec: 1, maxKnockdownsPerRound: 3 }) };
  };
  it('Round timer -> พัก -> ยกต่อไป -> ตัดสินคะแนน', () => {
    const { a, m } = mk();
    for (let i = 0; i < 4 * 60; i++) m.update(1 / 60); // intro 3s + 1s
    expect(m.phase).toBe('fight');
    a.stats.damageDealt = 30;
    for (let i = 0; i < 5 * 60; i++) m.update(1 / 60);
    expect(m.phase).toBe('break');
    for (let i = 0; i < 10 * 60; i++) m.update(1 / 60);
    expect(m.phase).toBe('over');
    expect(m.result?.method).toBe('Decision');
    expect(m.result?.winner).toBe(a);
  });
  it('Knockdown ของ AI นับ 10 แล้ว KO ถ้าไม่ลุก', () => {
    const { a, b, m } = mk();
    for (let i = 0; i < 200; i++) m.update(1 / 60);
    b.stats.health = 5;
    b.status = 'down';
    b.stats.knockdownsThisRound = 1;
    m.handleHit({ attacker: a, defender: b, knockdown: true, ko: false } as HitEvent);
    expect(m.phase).toBe('knockdown');
    (m as unknown as { aiGetUpAt: number }).aiGetUpAt = 99;
    for (let i = 0; i < 11 * 60; i++) m.update(1 / 60);
    expect(m.result?.method).toBe('KO');
    expect(m.result?.winner).toBe(a);
  });
  it('ผู้เล่นล้ม: ลุกได้ด้วยการยกการ์ดค้างไว้', () => {
    const { a, b, m } = mk();
    for (let i = 0; i < 200; i++) m.update(1 / 60);
    a.status = 'down';
    a.stats.knockdownsThisRound = 1;
    m.handleHit({ attacker: b, defender: a, knockdown: true, ko: false } as HitEvent);
    for (let i = 0; i < 120; i++) m.update(1 / 60);
    expect(m.phase).toBe('knockdown');
    a.detector.state.guardHeldMs = 1500;
    m.update(1 / 60);
    expect(m.phase).toBe('fight');
    expect(a.status).toBe('active');
  });
  it('ล้ม 3 ครั้งในยกเดียว = TKO', () => {
    const { a, b, m } = mk();
    for (let i = 0; i < 200; i++) m.update(1 / 60);
    b.stats.knockdownsThisRound = 3;
    m.handleHit({ attacker: a, defender: b, knockdown: true, ko: false } as HitEvent);
    expect(m.result?.method).toBe('TKO');
  });
});

describe('โปรโตคอลออนไลน์', () => {
  it('encode/decode ท่าทางได้ใกล้เคียงเดิม', () => {
    const p = makeRestPose();
    p.torsoOffset.set(0.12, -0.2, 0.01);
    p.chest.setFromAxisAngle(new Vector3(0, 1, 0), 0.4);
    p.arms.L.upper.set(0, 0, 1);
    p.arms.R.fore.set(0.6, 0, 0.8);
    const buf = encodePose(p);
    expect(buf.byteLength).toBeLessThan(128);
    const q = decodePose(buf);
    expect(q.torsoOffset.distanceTo(p.torsoOffset)).toBeLessThan(0.002);
    expect(q.chest.angleTo(p.chest)).toBeLessThan(0.001);
    expect(q.arms.L.upper.distanceTo(p.arms.L.upper)).toBeLessThan(0.001);
    expect(q.arms.R.fore.distanceTo(p.arms.R.fore)).toBeLessThan(0.001);
  });
});
