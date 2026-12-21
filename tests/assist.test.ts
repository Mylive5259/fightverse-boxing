import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BoxerRig, DIM } from '../src/character/boxerRig';
import { clonePose, makeRestPose, type PoseTarget, type Side } from '../src/core/types';
import { FIGHT_DISTANCE } from '../src/game/scene';
import { PunchAssist } from '../src/retarget/punchAssist';
import { solveArmIK } from '../src/retarget/armIK';
import { guardPose, look } from './helpers';

const REACH = DIM.upper + DIM.fore + DIM.handToGlove;

/**
 * จำลอง "ข้อมูลจากกล้องจริง" ที่ความลึกถูกบีบ: ผู้เล่นต่อยเต็มแขน แต่ระบบติดตามเห็นการพุ่งไปหน้าแค่ ~30%
 * แล้วดูว่า AI เติมหมัดให้สุดและเข้าเป้าหรือไม่
 */
function run(side: Side, path: (k: number) => Vector3, opts: { dur?: number; pole?: Vector3; strength?: number; from?: Vector3 } = {}) {
  const p = new BoxerRig(look);
  const c = new BoxerRig(look);
  c.root.position.set(0, 0, FIGHT_DISTANCE);
  c.root.rotation.y = Math.PI;
  c.root.updateMatrixWorld(true);
  c.apply(makeRestPose(), 0);
  const assist = new PunchAssist(p, () => ({ head: c.headPos(), body: c.bodyPos() }));
  assist.strength = opts.strength ?? 0.85;
  const tracked: PoseTarget = guardPose(p);
  const dt = 1 / 30; // อัตราการติดตามบนมือถือ
  const sh0 = p.shoulderPos(side);
  const g0 = sh0.clone().addScaledVector(tracked.arms[side].upper, DIM.upper).addScaledVector(tracked.arms[side].fore, DIM.fore + DIM.handToGlove);
  const frames: { assisted: Vector3; kind: string; phase: string; dist: number }[] = [];
  const step = (target: Vector3 | null) => {
    if (target) solveArmIK(p.shoulderPos(side), target, opts.pole ?? new Vector3(side === 'L' ? 0.5 : -0.5, -1, -0.3), DIM.upper, DIM.fore + DIM.handToGlove, tracked.arms[side]);
    const out = assist.apply(clonePose(tracked), dt);
    p.apply(out, 0);
    const g = p.glovePos(side);
    frames.push({ assisted: g, kind: assist.info[side].kind, phase: assist.info[side].phase, dist: g.distanceTo(p.shoulderPos(side)) });
  };
  for (let i = 0; i < 10; i++) step(null);
  if (opts.from) {
    // เตรียมท่าช้าๆ (ไม่ควรถูกนับเป็นหมัด) แล้วเริ่มหมัดจากจุดนั้น
    const from = opts.from;
    for (let i = 1; i <= 30; i++) step(g0.clone().addScaledVector(from, i / 30));
    g0.add(from);
  }
  const n = Math.round((opts.dur ?? 0.2) / dt);
  for (let i = 1; i <= n; i++) step(g0.clone().add(path(i / n)));
  for (let i = 0; i < 6; i++) step(null); // ค้าง
  for (let i = 1; i <= 8; i++) step(g0.clone().add(path(1 - i / 8))); // ดึงกลับ
  for (let i = 0; i < 12; i++) step(null);
  return { frames, head: c.headPos(), sh: p.shoulderPos(side) };
}

describe('AI Punch Assist (เติมหมัดให้สุด)', () => {
  it('แย็บที่กล้องเห็นพุ่งไปหน้าแค่ 20 ซม. -> ตัวละครเหยียดแขนสุดและเข้าเป้าศีรษะคู่ต่อสู้', () => {
    const { frames, head } = run('L', (k) => new Vector3(-0.05 * k, 0.04 * k, 0.2 * k), { dur: 0.12 });
    const best = Math.max(...frames.map((f) => f.dist));
    expect(frames.some((f) => f.kind === 'straight' && f.phase !== 'idle')).toBe(true);
    expect(best).toBeGreaterThan(REACH * 0.85);
    const closest = Math.min(...frames.map((f) => f.assisted.distanceTo(head)));
    expect(closest).toBeLessThan(DIM.headR + DIM.gloveR + 0.06);
  });
  it('ไม่มีผู้ช่วย (strength 0) -> หมัดสั้นตามที่กล้องเห็น', () => {
    const { frames } = run('L', (k) => new Vector3(-0.05 * k, 0.04 * k, 0.2 * k), { dur: 0.12, strength: 0 });
    expect(Math.max(...frames.map((f) => f.dist))).toBeLessThan(REACH * 0.8);
  });
  it('ฮุกซ้าย (ศอกยก เคลื่อนเข้ากลางด้านข้าง) ถูกจัดเป็น hook', () => {
    const { frames } = run('L', (k) => new Vector3(-0.34 * k, 0.05 * k, 0.05 * k), { dur: 0.15, pole: new Vector3(0.6, 0.6, -0.4) });
    expect(frames.find((f) => f.phase !== 'idle')?.kind).toBe('hook');
  });
  it('อัปเปอร์คัตขวา (พุ่งขึ้น) ถูกจัดเป็น upper', () => {
    // ลดนวมลงระดับอก (ช้า) แล้วพุ่งขึ้นเร็ว — กล้องเห็นการพุ่งไปหน้าน้อย
    const { frames } = run('R', (k) => new Vector3(0.03 * k, 0.36 * k, 0.05 * k), { dur: 0.12, pole: new Vector3(-0.3, -1, 0.3), from: new Vector3(0, -0.28, -0.02) });
    expect(frames.find((f) => f.phase !== 'idle')?.kind).toBe('upper');
  });
  it('ขยับช้าๆ ไม่ถูกเติม และหลังดึงกลับคืนสู่การติดตามล้วน', () => {
    const slow = run('L', (k) => new Vector3(0, 0, 0.12 * k), { dur: 1.5 });
    expect(slow.frames.every((f) => f.phase === 'idle')).toBe(true);
    const fast = run('L', (k) => new Vector3(-0.05 * k, 0.04 * k, 0.2 * k), { dur: 0.12 });
    expect(fast.frames[fast.frames.length - 1].phase).toBe('idle');
  });
});

describe('0.2.2: ไม่ออกหมัดเองเมื่อสัญญาณสั่น', () => {
  it('ข้อมือสั่นแบบสุ่ม ±3.5 ซม. ทุกเฟรม ไม่ทำให้ AI ออกหมัด', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.07;
    const { frames } = run('L', () => new Vector3(rnd(), rnd(), rnd()), { dur: 2.0 });
    expect(frames.filter((f) => f.phase !== 'idle').length).toBe(0);
  });
  it('ระหว่างเฟรมกล้อง (เรนเดอร์ 60 FPS แต่กล้อง 10 FPS) ไม่คิดความเร็วซ้ำจนเกิดหมัดผี', () => {
    const p = new BoxerRig(look);
    const assist = new PunchAssist(p, () => null);
    const pose = guardPose(p);
    let phaseHit = false;
    for (let i = 0; i < 120; i++) {
      // ทุก 6 เฟรมเรนเดอร์ จึงมีเฟรมกล้องใหม่ที่ขยับ 3 ซม. (0.3 m/s จริง)
      if (i % 6 === 0) pose.arms.L.fore.applyAxisAngle(new Vector3(1, 0, 0), i % 12 === 0 ? 0.1 : -0.1);
      const out = assist.apply(clonePose(pose), 1 / 60, Math.floor(i / 6) * 100);
      p.apply(out, 1 / 60);
      if (assist.info.L.phase !== 'idle') phaseHit = true;
    }
    expect(phaseHit).toBe(false);
  });
});
