import { FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import { Vector3 } from 'three';
import { BoxerRig } from '../src/character/boxerRig';
import { ActionDetector, isPunch, type ActionEvent } from '../src/combat/actionDetector';
import type { P3, Side, TrackingFrame } from '../src/core/types';
import { BodySolver } from '../src/tracking/bodySolver';
import { PunchAssist } from '../src/retarget/punchAssist';
import { clonePose } from '../src/core/types';
import { matchHands } from '../src/tracking/tracker';
import { FPS, makeTimeline, poseAt, segmentAt, timelineDuration } from './synthMotion';

/**
 * วัดความแม่นยำแบบออฟไลน์ด้วยวิดีโอสังเคราะห์ที่รู้ท่าจริง (ground truth)
 * วิดีโอ -> MediaPipe (ของจริง) -> BodySolver -> Retarget -> เทียบกับท่าจริง
 */
const params = new URLSearchParams(location.search);
const out = document.getElementById('out')!;
const video = document.getElementById('v') as HTMLVideoElement;
const log = (s: string) => (out.textContent += s + '\n');
const deg = (r: number) => (r * 180) / Math.PI;

async function run() {
  const useHands = params.get('hands') !== '0';
  const fileset = await FilesetResolver.forVisionTasks('/mediapipe-wasm');
  const pose = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: '/models/pose_landmarker_lite.task', delegate: 'CPU' },
    runningMode: 'VIDEO',
    numPoses: 1,
  });
  const hands = useHands
    ? await HandLandmarker.createFromOptions(fileset, { baseOptions: { modelAssetPath: '/models/hand_landmarker.task', delegate: 'CPU' }, runningMode: 'VIDEO', numHands: 2 })
    : null;
  video.src = params.get('video') ?? '/test-artifacts/synth.webm';
  await new Promise((r) => (video.onloadeddata = r));
  const tl = makeTimeline();
  const n = Math.floor(timelineDuration(tl) * FPS);
  const solver = new BodySolver();
  // กล้องสังเคราะห์: vfov 60° ที่ 4:3 => hfov ≈ 75.2°
  solver.calib.hfovDeg = Number(params.get('hfov') ?? 75.2);
  if (params.get('depth') === '0') solver.depthAssist = false;
  solver.calib.cameraAzimuthDeg = Number(params.get('az') ?? 0);
  const rig = new BoxerRig({ skin: 0, shorts: 0, gloves: 0, trim: 0, shoes: 0 });
  const gtRig = new BoxerRig({ skin: 0, shorts: 0, gloves: 0, trim: 0, shoes: 0 });
  const det = new ActionDetector(rig, 'L');
  const assist = new PunchAssist(rig, () => null);
  assist.strength = Number(params.get('assist') ?? 0);
  assist.aim = false;
  solver.forwardGain = Number(params.get('gain') ?? 1);
  const events: ActionEvent[] = [];
  const err = { upper: [] as number[], fore: [] as number[], glove: [] as number[], gloveStrike: [] as number[], head: [] as number[] };
  let found = 0;
  let poseMs = 0;
  let calib: string | null = null;
  const perLabel: Record<string, number[]> = {};

  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / FPS;
    video.currentTime = t;
    await new Promise((r) => (video.onseeked = r));
    const ts = i * (1000 / FPS);
    const t0 = performance.now();
    const pr = pose.detectForVideo(video, ts);
    poseMs += performance.now() - t0;
    const world = (pr.worldLandmarks[0]?.map((l) => ({ x: l.x, y: l.y, z: l.z, v: l.visibility })) ?? null) as P3[] | null;
    const image = (pr.landmarks[0]?.map((l) => ({ x: l.x, y: l.y, z: l.z, v: l.visibility })) ?? null) as P3[] | null;
    let handObs: TrackingFrame['hands'] = [];
    if (hands && image && i % 2 === 0) {
      const hr = hands.detectForVideo(video, ts);
      handObs = matchHands(image, hr.landmarks, hr.worldLandmarks, hr.handedness.map((h) => h[0]?.score ?? 0));
    }
    const frame: TrackingFrame = { frameTime: ts, doneTime: ts, poseMs: 0, handMs: 0, world, image, hands: handObs, videoWidth: video.videoWidth, videoHeight: video.videoHeight };
    const seg = segmentAt(tl, t);
    // คาลิเบรตตามช่วงในวิดีโอ (เหมือนผู้เล่นจริงทำตามคำสั่งในเกม)
    if (seg.label === 'calib-neutral' && t > 0.8 && calib !== 'neutral') {
      solver.beginCalibration('neutral');
      calib = 'neutral';
    }
    if (seg.label === 'calib-tpose' && calib === 'neutral') {
      log('calib neutral: ' + solver.endCalibration());
      calib = 'wait';
    }
    if (seg.label === 'calib-tpose' && t > seg.start + 1.0 && calib === 'wait') {
      solver.beginCalibration('limbs');
      calib = 'limbs';
    }
    if (seg.label === 'rest' && calib === 'limbs') {
      log('calib limbs: ' + solver.endCalibration());
      calib = 'done';
    }
    const p0 = solver.solve(frame);
    if (!p0) continue;
    const p = assist.apply(clonePose(p0), 1 / FPS);
    found++;
    rig.apply(p, 1 / FPS);
    events.push(...det.update(p, ts, 1 / FPS));
    const gt = poseAt(gtRig, tl, t).pose;
    gtRig.apply(gt, 0);
    if (params.get('trace') && i >= 178 && i <= 240) {
      const g = rig.glovePos('L').sub(rig.shoulderPos('L'));
      const gg = gtRig.glovePos('L').sub(gtRig.shoulderPos('L'));
      const gR = rig.glovePos('R').sub(rig.shoulderPos('R'));
      const ggR = gtRig.glovePos('R').sub(gtRig.shoulderPos('R'));
      const f2 = (v: Vector3) => [v.x, v.y, v.z].map((x) => x.toFixed(2)).join(',');
      log(`${i} ${seg.label.padEnd(6)} L trk ${f2(g)} gt ${f2(gg)} | R trk ${f2(gR)} gt ${f2(ggR)} | vL ${rig.gloveVel.L.length().toFixed(1)} wz ${(-world![15].z).toFixed(2)}`);
    }
    if (params.get('trace') && i > 240) break;
    if (params.get('debug') && [200, 215, 222, 262, 280].includes(i)) {
      const f3 = (v: { x: number; y: number; z: number }) => [v.x, v.y, v.z].map((x) => x.toFixed(3)).join(',');
      const cam = solver.cameraModel(frame);
      const W = (k: number) => new Vector3(world![k].x, -world![k].y, -world![k].z);
      const midZ = (W(11).z + W(12).z) / 2;
      const sh = cam.backProject(image![11], W(11).z - midZ);
      const el = cam.backProject(image![13], W(13).z - midZ);
      const wr = cam.backProject(image![15], W(15).z - midZ);
      const gsh = gtRig.shoulderPos('L');
      const gel = gtRig.fore.L.getWorldPosition(new Vector3());
      const gwr = gtRig.hand.L.getWorldPosition(new Vector3());
      log(`#${i} ${seg.label} D=${cam.D.toFixed(2)} L=${solver.calib.upperLen.L.toFixed(3)},${solver.calib.foreLen.L.toFixed(3)}`);
      log(`  mp(img+mpz) el-sh ${f3(el.clone().sub(sh))} wr-el ${f3(wr.clone().sub(el))}`);
      log(`  gt          el-sh ${f3(gel.clone().sub(gsh))} wr-el ${f3(gwr.clone().sub(gel))}`);
      log(`  solved dirs upper ${f3(p.arms.L.upper)} fore ${f3(p.arms.L.fore)}`);
      log(`  gt dirs     upper ${f3(gt.arms.L.upper)} fore ${f3(gt.arms.L.fore)}`);
    }
    if (params.get('debug') && i > 285) break;
    if (t < 5) continue; // ไม่นับช่วงคาลิเบรต
    for (const s of ['L', 'R'] as Side[]) {
      const eu = deg(p.arms[s].upper.angleTo(gt.arms[s].upper));
      const ef = deg(p.arms[s].fore.angleTo(gt.arms[s].fore));
      err.upper.push(eu);
      err.fore.push(ef);
      // ตำแหน่งนวมเทียบกับไหล่ของแต่ละ rig (ตัดผลจาก slip ที่วัดแยก)
      const g = rig.glovePos(s).sub(rig.shoulderPos(s));
      const gg = gtRig.glovePos(s).sub(gtRig.shoulderPos(s));
      const ge = g.distanceTo(gg) * 100;
      err.glove.push(ge);
      if (seg.label !== 'rest') err.gloveStrike.push(ge);
      (perLabel[seg.label] ??= []).push(ge);
    }
    err.head.push(rig.headPos().distanceTo(gtRig.headPos()) * 100);
  }

  const stat = (a: number[]) => {
    const b = [...a].sort((x, y) => x - y);
    const m = b.reduce((x, y) => x + y, 0) / Math.max(1, b.length);
    return { mean: +m.toFixed(1), median: +(b[Math.floor(b.length / 2)] ?? 0).toFixed(1), p90: +(b[Math.floor(b.length * 0.9)] ?? 0).toFixed(1) };
  };
  // การรู้จำท่า: แต่ละช่วงท่า เทียบกับเหตุการณ์ที่ตรวจพบในช่วงนั้น (+0.3 วินาที)
  const actions = tl.filter((s) => !['rest', 'calib-neutral', 'calib-tpose'].includes(s.label));
  let correct = 0;
  const confusion: Record<string, Record<string, number>> = {};
  for (const s of actions) {
    const inWin = events.filter((e) => e.type !== 'guard' && e.t >= s.start * 1000 && e.t <= (s.start + s.dur + 0.3) * 1000);
    const got = inWin[0]?.type ?? 'none';
    if (got === s.label) correct++;
    (confusion[s.label] ??= {})[got] = (confusion[s.label][got] ?? 0) + 1;
  }
  const falsePunches = events.filter((e) => isPunch(e.type) && !actions.some((s) => e.t >= s.start * 1000 && e.t <= (s.start + s.dur + 0.3) * 1000)).length;
  const per: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(perLabel)) per[k] = stat(v).mean;
  const result = {
    frames: n,
    poseFoundPct: +((100 * found) / n).toFixed(1),
    poseInferenceMsMean_thisMachine: +(poseMs / n).toFixed(1),
    upperArmAngleErrDeg: stat(err.upper),
    forearmAngleErrDeg: stat(err.fore),
    gloveRelShoulderErrCm: stat(err.glove),
    gloveErrDuringActionsCm: stat(err.gloveStrike),
    gloveErrByActionCm: per,
    headPosErrCm: stat(err.head),
    actionRecognition: { correct, total: actions.length, pct: +((100 * correct) / actions.length).toFixed(1), falsePunches, confusion },
    calibration: solver.calib,
  };
  log(JSON.stringify(result, null, 2));
  Object.assign(window, { accuracyResult: result });
}
run().catch((e) => {
  log('ERROR ' + (e as Error).stack);
  Object.assign(window, { accuracyResult: { error: String(e) } });
});
