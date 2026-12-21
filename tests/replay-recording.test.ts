/**
 * เล่นไฟล์บันทึกจริงจากมือถือผ่าน pipeline ทั้งหมด (BodySolver -> PunchAssist -> Rig -> ActionDetector)
 * รัน: REC=/path/to/rec.json npx vitest run tests/replay-recording.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { Vector3 } from 'three';
import { it } from 'vitest';
import { BoxerRig } from '../src/character/boxerRig';
import { ActionDetector } from '../src/combat/actionDetector';
import { clonePose, type TrackingFrame } from '../src/core/types';
import { FIGHT_DISTANCE } from '../src/game/scene';
import { PunchAssist } from '../src/retarget/punchAssist';
import { BodySolver } from '../src/tracking/bodySolver';
import { look } from './helpers';

const REC = process.env.REC;
it.skipIf(!REC)('replay recording', () => {
  const rec = JSON.parse(readFileSync(REC!, 'utf8'));
  const frames: TrackingFrame[] = rec.frames;
  const meta = rec.meta;
  const solver = new BodySolver();
  Object.assign(solver.calib, meta.calibration);
  solver.forwardGain = Number(process.env.GAIN ?? meta.settings?.forwardGain ?? 1.5);
  if (process.env.DEPTH === '0') solver.depthAssist = false;
  const p = new BoxerRig(look);
  const c = new BoxerRig(look);
  c.root.position.set(0, 0, FIGHT_DISTANCE);
  c.root.rotation.y = Math.PI;
  c.root.updateMatrixWorld(true);
  const assist = new PunchAssist(p, () => ({ head: c.headPos(), body: c.bodyPos() }));
  assist.strength = Number(process.env.ASSIST ?? 0.85);
  const det = new ActionDetector(p, 'L');
  if (process.env.DET_START) det.cfg.startSpeed = Number(process.env.DET_START);
  if (process.env.DET_TRAVEL) det.cfg.minTravel = Number(process.env.DET_TRAVEL);
  const prompts: { action: string | null; t: number }[] = meta.prompts ?? [];
  const out: string[] = [];
  const events: { t: number; type: string }[] = [];
  const f3 = (v: Vector3) => [v.x, v.y, v.z].map((x) => x.toFixed(2)).join(',');
  let last = frames[0].frameTime;
  // คาลิเบรตการ์ดใหม่จากช่วงยืนการ์ดก่อนคำสั่งแรก (ไฟล์เวอร์ชันเก่ายังไม่มีค่านี้)
  if (!solver.calib.guardForward && process.env.RECAL !== '0') {
    const firstPrompt = prompts[0]?.t ?? 1500;
    solver.beginCalibration('neutral');
    for (const f of frames.filter((x) => x.frameTime < firstPrompt - 100)) solver.solve(f);
    console.log('recalibrated:', solver.endCalibration(), JSON.stringify(solver.calib.guardForward));
    solver.reset();
  }
  for (const f of frames) {
    const dt = Math.max((f.frameTime - last) / 1000, 1 / 60);
    last = f.frameTime;
    const pose0 = solver.solve(f);
    if (!pose0) continue;
    const pose = assist.apply(clonePose(pose0), dt, f.frameTime);
    p.apply(pose, dt);
    p.constrainGloves(c.obstacles());
    for (const e of det.update(pose, f.frameTime, dt)) if (e.type !== 'guard') events.push({ t: e.t, type: e.type });
    const pr = [...prompts].reverse().find((x) => x.t <= f.frameTime);
    const gL = p.glovePos('L').sub(p.shoulderPos('L'));
    const gR = p.glovePos('R').sub(p.shoulderPos('R'));
    out.push(
      `${Math.round(f.frameTime)}\t${pr?.action ?? '-'}\tL ${f3(gL)} ${assist.info.L.phase}/${assist.info.L.kind}\tR ${f3(gR)} ${assist.info.R.phase}/${assist.info.R.kind}\tupL ${f3(pose0.arms.L.upper)} foL ${f3(pose0.arms.L.fore)}\tslip ${solver.features.slipX.toFixed(2)} duck ${solver.features.duck.toFixed(2)}`,
    );
  }
  writeFileSync(process.env.OUT ?? '/tmp/replay.tsv', out.join('\n'));
  // สรุปต่อคำสั่ง
  const summary: string[] = [];
  for (let i = 0; i < prompts.length - 1; i++) {
    const a = prompts[i];
    const b = prompts[i + 1];
    const ev = events.filter((e) => e.t >= a.t && e.t < Math.min(b.t, a.t + 2500)).map((e) => e.type);
    summary.push(`${a.action}\t→ ${ev.join(',') || '-'}`);
  }
  writeFileSync((process.env.OUT ?? '/tmp/replay.tsv') + '.summary', summary.join('\n'));
});
