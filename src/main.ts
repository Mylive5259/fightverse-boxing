import { Vector3 } from 'three';
import { BoxerRig } from './character/boxerRig';
import { ActionDetector, isPunch, type ActionEvent } from './combat/actionDetector';
import { CombatSystem, type HitEvent } from './combat/combatSystem';
import { Fighter } from './combat/fighter';
import { clamp } from './core/math';
import { ACTION_LABEL_TH, clonePose, type TrackingFrame } from './core/types';
import { PunchAssist } from './retarget/punchAssist';
import { AIController, LocalTrackingController, type AIDifficulty } from './game/controllers';
import { Match } from './game/match';
import { Arena, FIGHT_DISTANCE } from './game/scene';
import { TrainingSession } from './game/training';
import { Metrics } from './perf/metrics';
import { BodySolver } from './tracking/bodySolver';
import { startFrontCamera } from './tracking/camera';
import { ReplaySource, TrackingRecorder, type Recording } from './tracking/replay';
import { CameraTracker, type TrackingSource } from './tracking/tracker';
import { drawCamView } from './ui/camView';

type Mode = 'fight' | 'training' | 'lab';
const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  canvas: $<HTMLCanvasElement>('view'),
  video: $<HTMLVideoElement>('video'),
  menu: $('menu'),
  hud: $('hud'),
  status: $('status'),
  big: $('big'),
  prompt: $('prompt'),
  feed: $('feed'),
  metrics: $('metrics'),
  cam: $<HTMLCanvasElement>('cam'),
  panel: $('panel'),
  clock: $('clock'),
  round: $('round'),
  p1hp: $('p1hp'),
  p1st: $('p1st'),
  p2hp: $('p2hp'),
  p2st: $('p2st'),
  file: $<HTMLInputElement>('fileVideo'),
};

const isMobile = /iPhone|iPad|Android/i.test(navigator.userAgent);
const arena = new Arena(ui.canvas, { lowPower: isMobile || params.get('low') === '1' });
const resize = () => arena.resize(window.innerWidth, window.innerHeight);
window.addEventListener('resize', resize);
resize();

const metrics = new Metrics();
const solver = new BodySolver();
if (params.get('hfov')) solver.calib.hfovDeg = Number(params.get('hfov'));
const recorder = new TrackingRecorder();
let source: TrackingSource | null = null;
let trackerRef: CameraTracker | null = null;
let mode: Mode = 'lab';
let stance: 'orthodox' | 'southpaw' = 'orthodox';
let difficulty: AIDifficulty = 'normal';
let cameraInfo: Record<string, unknown> = {};

// ---- นักมวยสองคน (ระยะคงที่ ไม่มีการเดิน) ----
let playerRig = new BoxerRig({ skin: 0xd6a27a, shorts: 0xb3131b, gloves: 0xd8262e, trim: 0xf2f2f2, shoes: 0x1a1a1a }, stance);
let cpuRig = new BoxerRig({ skin: 0x8d5a3b, shorts: 0x14306e, gloves: 0x2457d6, trim: 0xf2c84b, shoes: 0xf2f2f2 }, 'orthodox');
function placeRigs() {
  arena.scene.add(playerRig.root, cpuRig.root);
  playerRig.root.position.set(0, 0, 0);
  cpuRig.root.position.set(0, 0, FIGHT_DISTANCE);
  cpuRig.root.rotation.y = Math.PI;
  playerRig.root.updateMatrixWorld(true);
  cpuRig.root.updateMatrixWorld(true);
}
placeRigs();

let playerCtrl: LocalTrackingController | null = null;
const makeAssist = () => new PunchAssist(playerRig, () => ({ head: cpuRig.headPos(), body: cpuRig.bodyPos() }));
let assist = makeAssist();
let ai = new AIController(cpuRig, playerRig, difficulty);
let player = new Fighter('YOU', playerRig, new ActionDetector(playerRig, stance === 'orthodox' ? 'L' : 'R'));
let cpu = new Fighter('CPU', cpuRig, new ActionDetector(cpuRig, 'L'));
const combat = new CombatSystem();
let match: Match | null = null;
let training: TrainingSession | null = null;
let calibrating = false;

function status(s: string) {
  ui.status.textContent = s;
}
function big(text: string, ms = 1100) {
  ui.big.textContent = text;
  ui.big.classList.add('show');
  clearTimeout((big as unknown as { t: number }).t);
  (big as unknown as { t: number }).t = window.setTimeout(() => ui.big.classList.remove('show'), ms);
}
function feed(text: string) {
  const d = document.createElement('div');
  d.textContent = text;
  ui.feed.prepend(d);
  while (ui.feed.childElementCount > 5) ui.feed.lastElementChild!.remove();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function resetFighters() {
  arena.scene.remove(playerRig.root, cpuRig.root);
  playerRig = new BoxerRig({ skin: 0xd6a27a, shorts: 0xb3131b, gloves: 0xd8262e, trim: 0xf2f2f2, shoes: 0x1a1a1a }, stance);
  cpuRig = new BoxerRig({ skin: 0x8d5a3b, shorts: 0x14306e, gloves: 0x2457d6, trim: 0xf2c84b, shoes: 0xf2f2f2 }, 'orthodox');
  placeRigs();
  ai = new AIController(cpuRig, playerRig, difficulty);
  player = new Fighter('YOU', playerRig, new ActionDetector(playerRig, stance === 'orthodox' ? 'L' : 'R'));
  cpu = new Fighter('CPU', cpuRig, new ActionDetector(cpuRig, 'L'));
  cpu.damageMult = ai.params.dmg;
  const strength = assist.strength;
  assist = makeAssist();
  assist.strength = strength;
  if (source) playerCtrl = new LocalTrackingController(source, solver);
}

combat.onHit = (h: HitEvent) => {
  const who = h.defender === player ? 'โดน' : 'ต่อยเข้า';
  if (h.defender === player && !h.blocked) arena.cameraShake(clamp(h.damage / 8, 0.3, 1.5));
  feed(`${who}${h.zone === 'head' ? 'หน้า' : 'ลำตัว'}${h.blocked ? ' (บล็อก)' : ''} ${h.damage.toFixed(1)} · ${h.speed.toFixed(1)} m/s`);
  match?.handleHit(h);
  training?.handleHit(h, h.defender === player);
};

// ---------- เริ่มเกม ----------
async function startTracking(): Promise<TrackingSource> {
  const replayUrl = params.get('replay');
  if (replayUrl) {
    const rec = (await (await fetch(replayUrl)).json()) as Recording;
    const r = new ReplaySource(rec);
    r.run();
    cameraInfo = { source: 'replay', url: replayUrl, frames: rec.frames.length };
    return r;
  }
  const src = (params.get('source') || $<HTMLSelectElement>('optSource').value || 'camera') as 'camera' | 'file' | 'demo';
  if (src === 'demo') {
    // วิดีโอสังเคราะห์ที่รู้ท่าจริง (กล้อง vfov 60° 4:3 => hfov 75.2°)
    ui.video.src = `${import.meta.env.BASE_URL}demo/synth.mp4`;
    ui.video.loop = true;
    ui.video.muted = true;
    ui.video.setAttribute('playsinline', '');
    await ui.video.play();
    solver.calib.hfovDeg = 75.2;
    cameraInfo = { source: 'demo', width: ui.video.videoWidth, height: ui.video.videoHeight };
  } else if (src === 'file') {
    const file = await pickFile();
    ui.video.src = URL.createObjectURL(file);
    ui.video.loop = true;
    ui.video.muted = true;
    ui.video.setAttribute('playsinline', '');
    await ui.video.play();
    cameraInfo = { source: 'file', name: file.name, width: ui.video.videoWidth, height: ui.video.videoHeight };
  } else {
    status('กำลังเปิดกล้องหน้า…');
    try {
      cameraInfo = { source: 'camera', ...(await startFrontCamera(ui.video)) };
    } catch (e) {
      throw new Error(`${(e as Error).message}\n(ถ้าเปิดจากลิงก์ที่ฝังในหน้าอื่น กล้องอาจถูกบล็อก — เลือก "ไฟล์วิดีโอ" หรือ "วิดีโอตัวอย่าง" แทน)`);
    }
  }
  const tracker = await CameraTracker.create(
    ui.video,
    {
      handsEvery: Number(params.get('hands') ?? $<HTMLSelectElement>('optHands').value),
      delegate: (params.get('delegate') ?? $<HTMLSelectElement>('optDelegate').value) as 'GPU' | 'CPU',
      poseModel: (params.get('pose') ?? $<HTMLSelectElement>('optPose').value) as 'lite' | 'full',
      worker: params.get('worker') !== '0',
    },
    status,
  );
  cameraInfo.delegate = tracker.delegateInUse;
  cameraInfo.thread = tracker.threadMode;
  trackerRef = tracker;
  cameraInfo.models = tracker.modelSource;
  tracker.start();
  return tracker;
}

function pickFile(): Promise<File> {
  return new Promise((resolve, reject) => {
    ui.file.onchange = () => (ui.file.files?.[0] ? resolve(ui.file.files[0]) : reject(new Error('ไม่ได้เลือกไฟล์')));
    ui.file.click();
  });
}

async function start(m: Mode) {
  mode = m;
  solver.calib.cameraAzimuthDeg = Number(params.get('az') ?? $<HTMLSelectElement>('optAz').value);
  solver.forwardGain = Number(params.get('gain') ?? $<HTMLSelectElement>('optGain').value);
  solver.mirror = (params.get('mirror') ?? $<HTMLSelectElement>('optMirror').value) === '1';
  assist.strength = Number(params.get('assist') ?? $<HTMLSelectElement>('optAssist').value);
  // วิดีโอตัวอย่างถ่ายจากกล้องเฉียงซ้าย 30°
  if ((params.get('source') ?? $<HTMLSelectElement>('optSource').value) === 'demo') solver.calib.cameraAzimuthDeg = 30;
  stance = $<HTMLSelectElement>('optStance').value as typeof stance;
  difficulty = $<HTMLSelectElement>('optDiff').value as AIDifficulty;
  try {
    if (!source) {
      source = await startTracking();
      source.onFrame = (f: TrackingFrame) => {
        metrics.onTrack(f.frameTime, f.poseMs, f.handMs, !!f.world, solver.features.armVis.L * 0.5 + solver.features.armVis.R * 0.5);
        recorder.push(f);
      };
    }
    resetFighters();
    try {
      await (navigator as Navigator & { wakeLock?: { request(t: string): Promise<unknown> } }).wakeLock?.request('screen');
    } catch {
      /* ไม่รองรับ */
    }
    ui.menu.classList.add('hidden');
    ui.hud.classList.remove('hidden');
    ui.cam.classList.toggle('hidden', m !== 'lab');
    match = null;
    training = null;
    ai.passive = m !== 'fight';
    if (!solver.calib.hasNeutral && params.get('skipcalib') !== '1') {
      if (cameraInfo.source === 'demo') await calibrateFromDemo();
      else await calibrate(true);
    }
    if (m === 'fight') {
      match = new Match(player, cpu, { rounds: 3, roundSec: Number(params.get('roundSec') ?? 90), breakSec: 20, maxKnockdownsPerRound: 3 });
      match.onMessage = (t) => big(t);
      combat.tuning.damageScale = 1;
    } else if (m === 'training') {
      training = new TrainingSession(ai, Number(params.get('reps') ?? 3));
      // บันทึกการติดตามตลอดการฝึกอัตโนมัติ (พร้อมคำสั่งแต่ละท่า) เพื่อใช้ปรับระบบจากการเคลื่อนไหวจริง
      recorder.start();
      trainingPrompts.length = 0;
      training.onPrompt = (p, label) => {
        ui.prompt.textContent = label;
        trainingPrompts.push({ action: p, t: performance.now() - recorder.startedAt });
      };
      training.onResult = (r) => feed(`${r.correct ? '✓' : '✗'} ${ACTION_LABEL_TH[r.prompt]}${r.detected && !r.correct ? ` → ${ACTION_LABEL_TH[r.detected]}` : ''}${r.reactionMs ? ` · ${Math.round(r.reactionMs)} ms` : ''}`);
      combat.tuning.damageScale = 0.4;
    }
  } catch (e) {
    console.error(e);
    ui.menu.classList.remove('hidden');
    ui.hud.classList.add('hidden');
    status(`เริ่มไม่สำเร็จ: ${(e as Error).message}`);
  }
}

async function waitForPose(timeoutMs = 15000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (source?.latest()?.world) return true;
    await sleep(100);
  }
  return false;
}

/** วิดีโอตัวอย่าง: ช่วง 0–2.5 วิ = ท่าการ์ด, 2.5–5 วิ = ท่า T — คาลิเบรตตามเวลาในคลิป */
async function calibrateFromDemo() {
  calibrating = true;
  ui.video.currentTime = 0;
  const until = async (t: number) => {
    while (ui.video.currentTime < t || ui.video.currentTime > 40) await sleep(30);
  };
  ui.prompt.textContent = 'คาลิเบรตจากวิดีโอตัวอย่าง…';
  await until(0.8);
  solver.beginCalibration('neutral');
  await until(2.3);
  feed(solver.endCalibration());
  await until(3.5);
  solver.beginCalibration('limbs');
  await until(4.8);
  feed(solver.endCalibration());
  ui.prompt.textContent = '';
  calibrating = false;
}

async function calibrate(full: boolean) {
  calibrating = true;
  ui.prompt.textContent = 'ยืนให้กล้องเห็นตั้งแต่ศีรษะถึงเอว';
  if (!(await waitForPose())) {
    ui.prompt.textContent = 'ยังมองไม่เห็นผู้เล่น — ปรับมุมกล้อง';
    await waitForPose(60000);
  }
  // ระยะใกล้เกินไปทำให้หมัดพุ่งเข้ากล้องผิดรูปมาก (มุมมองบิด) -> ให้ถอยจนได้ ~1.6 ม. ขึ้นไป
  const t0 = performance.now();
  let okSince = 0;
  while (performance.now() - t0 < 15000) {
    const f = source?.latest();
    const d = f ? solver.estimateDistance(f) : null;
    if (d !== null) {
      if (d >= 1.6) {
        okSince ||= performance.now();
        ui.prompt.textContent = `ระยะดี (~${d.toFixed(1)} ม.) ยืนนิ่ง…`;
        if (performance.now() - okSince > 800) break;
      } else {
        okSince = 0;
        ui.prompt.textContent = `ใกล้กล้องเกินไป (~${d.toFixed(1)} ม.) — ถอยหลังให้ห่าง ~2 ม.`;
      }
    }
    await sleep(150);
  }
  cameraInfo.distanceM = source?.latest() ? Number(solver.estimateDistance(source.latest()!)?.toFixed(2)) : null;
  ui.prompt.textContent = 'ยกการ์ด ยืนนิ่ง…';
  await sleep(1200);
  solver.beginCalibration('neutral');
  await sleep(1800);
  feed(solver.endCalibration());
  if (full) {
    ui.prompt.textContent = 'กางแขนตรงออกข้างลำตัว (ท่า T)';
    await sleep(1500);
    solver.beginCalibration('limbs');
    await sleep(2000);
    feed(solver.endCalibration());
    // วัดมุมกล้อง: แขนที่ชี้ตรงไปหาคู่ต่อสู้ต้องเป็นแนวนอนไปข้างหน้า
    ui.prompt.textContent = 'ยื่นแขนทั้งสองตรงไปข้างหน้า ระดับไหล่ ค้างไว้';
    await sleep(1600);
    solver.beginCalibration('reach');
    await sleep(1600);
    feed(solver.endCalibration());
    // วัดการ์ดอีกครั้งหลังรู้มุมกล้อง (ใช้ปรับระยะหมัด)
    ui.prompt.textContent = 'กลับมายกการ์ด ยืนนิ่ง…';
    await sleep(1200);
    solver.beginCalibration('neutral');
    await sleep(1500);
    feed(solver.endCalibration());
  }
  ui.prompt.textContent = 'พร้อม!';
  await sleep(700);
  ui.prompt.textContent = '';
  calibrating = false;
}

// ---------- ลูปหลัก ----------
let last = performance.now();
let lastLatencyFrame: TrackingFrame | null = null;
let hudT = 0;
let lastRecording: string | null = null;
const trainingPrompts: { action: unknown; t: number }[] = [];
let renderCost = 0;
const restPose = new AIController(playerRig, cpuRig, 'easy');
restPose.enabled = false;

function frame(now: number) {
  const dtMs = now - last;
  last = now;
  const dt = clamp(dtMs / 1000, 0, 0.1);
  metrics.onRender(dtMs);

  // ผู้เล่น: ท่าทางมาจากกล้องโดยตรง
  // ท่าจากกล้อง -> AI เติมหมัดให้สุด (ใช้สำเนา เพื่อไม่ให้รบกวนสถานะของตัวแก้ท่า)
  const tracked = playerCtrl ? playerCtrl.update(dt) : null;
  const pPose = playerCtrl && tracked ? assist.apply(clonePose(tracked), dt, playerCtrl.appliedFrame?.frameTime ?? null) : restPose.update(dt);
  playerRig.apply(pPose, dt);
  const af = playerCtrl?.appliedFrame;
  if (af && af !== lastLatencyFrame) {
    lastLatencyFrame = af;
    // ท่าจากเฟรมกล้องนี้จะขึ้นจอในการ refresh ถัดไป
    const refresh = clamp(metrics.renderDt.mean || 16.7, 6, 34);
    metrics.onLatency(now + refresh - af.frameTime);
  }

  ai.enabled = mode !== 'lab' && !calibrating && (!match || match.phase === 'fight');
  const cPose = ai.update(dt);
  cpuRig.apply(cPose, dt);

  const pEvents = player.detector.update(pPose, now, dt);
  const cEvents = cpu.detector.update(cPose, now, dt);
  for (const e of pEvents) onPlayerAction(e);

  if (!calibrating) {
    if (mode === 'fight' && match) {
      if (match.fightActive) {
        combat.registerActions(player, pEvents);
        combat.registerActions(cpu, cEvents);
        combat.step(player, cpu);
      }
      match.update(dt);
    } else if (mode === 'training' && training) {
      combat.registerActions(player, pEvents);
      player.tick(dt);
      combat.step(player, cpu);
      player.status = 'active';
      cpu.status = 'active';
      player.stats.health = Math.max(player.stats.health, 30);
      cpu.stats.health = Math.max(cpu.stats.health, 30);
      training.guardHeld = player.detector.state.guard;
      training.update(dt, now, pEvents);
      if (training.done && !ui.panel.dataset.shown) {
        ui.panel.dataset.shown = '1';
        if (recorder.recording) lastRecording = recorder.stop({ ...buildReport(), prompts: trainingPrompts, results: training.results });
        showReport();
      }
    }
  }

  // กันนวมทะลุ (หลังคำนวณการโดนแล้ว)
  playerRig.constrainGloves(cpuRig.obstacles());
  cpuRig.constrainGloves(playerRig.obstacles());

  arena.updateCamera(dt, playerRig.headPos());
  const r0 = performance.now();
  arena.render();
  renderCost = renderCost * 0.95 + (performance.now() - r0) * 0.05;
  arena.adapt(metrics.fps, renderCost);

  hudT += dt;
  if (hudT > 0.1) {
    hudT = 0;
    updateHud();
  }
  if (mode === 'lab' && !ui.cam.classList.contains('hidden')) drawCamView(ui.cam, ui.video, source?.latest() ?? null);
  requestAnimationFrame(frame);
}

function onPlayerAction(e: ActionEvent) {
  if (mode === 'lab' || !isPunch(e.type)) feed(`${ACTION_LABEL_TH[e.type]}${e.speed ? ` · ${e.speed.toFixed(1)} m/s` : ''}`);
}

function updateHud() {
  const pct = (x: number) => `${clamp(x, 0, 100)}%`;
  ui.p1hp.style.width = pct(player.stats.health);
  ui.p1st.style.width = pct(player.stats.stamina);
  ui.p2hp.style.width = pct(cpu.stats.health);
  ui.p2st.style.width = pct(cpu.stats.stamina);
  if (match) {
    const t = Math.max(0, Math.ceil(match.timeLeft));
    ui.clock.textContent = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
    ui.round.textContent = match.phase === 'break' ? `พัก ${Math.ceil(match.phaseT)}` : `ROUND ${match.round}/${match.cfg.rounds}`;
  } else if (training) {
    ui.clock.textContent = `${training.results.length}/${training.total}`;
    ui.round.textContent = 'TRAINING';
  } else {
    ui.clock.textContent = 'LAB';
    ui.round.textContent = 'TRACKING';
  }
  const f = solver.features;
  const lat = metrics.latency;
  const lines = [
    `FPS ${metrics.fps.toFixed(0)}  track ${metrics.trackFps.toFixed(0)}`,
    `pose ${metrics.poseMs.mean.toFixed(1)}ms  hand ${metrics.handMs.mean.toFixed(1)}ms`,
    `latency ${lat.mean.toFixed(0)}ms (p95 ${lat.pct(0.95).toFixed(0)})`,
    `conf ${(metrics.confidence.mean * 100).toFixed(0)}%  ${cameraInfo.delegate ?? ''} ${trackerRef?.threadMode ?? ''}  res ${arena.pixelRatio.toFixed(2)}`,
  ];
  if (mode === 'lab') {
    lines.push(
      `slip ${f.slipX.toFixed(2)} duck ${f.duck.toFixed(2)}`,
      `yaw ${((f.yaw * 180) / Math.PI).toFixed(0)}° roll ${((f.roll * 180) / Math.PI).toFixed(0)}°`,
      `hand L:${f.handTracked.L ? '✓' : '-'} R:${f.handTracked.R ? '✓' : '-'}  guard ${player.detector.state.guard ? 'ON' : '-'}`,
      `AI หมัด ${Math.round(assist.strength * 100)}%  L:${assist.info.L.phase === 'idle' ? '-' : assist.info.L.kind} R:${assist.info.R.phase === 'idle' ? '-' : assist.info.R.kind}`,
    );
  }
  if (recorder.recording) lines.push(`● REC ${recorder.count}`);
  ui.metrics.textContent = lines.join('\n');
}

function buildReport() {
  return {
    app: 'FIGHTVERSE BOXING 0.2.5',
    settings: { forwardGain: solver.forwardGain, mirror: solver.mirror, depthAssist: solver.depthAssist, punchAssist: assist.strength },
    time: new Date().toString(),
    userAgent: navigator.userAgent,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
    camera: cameraInfo,
    calibration: { ...solver.calib },
    metrics: { ...metrics.report(), droppedCameraFrames: trackerRef?.droppedFrames ?? 0, renderPixelRatio: arena.pixelRatio },
    training: training?.summary() ?? null,
    match: match ? { round: match.round, result: match.result ? { method: match.result.method, winner: match.result.winner?.name ?? null, scores: match.result.scores } : null, player: player.stats, cpu: cpu.stats } : null,
  };
}

function showReport() {
  const r = buildReport();
  const m = r.metrics;
  const rows = (r.training?.rows ?? [])
    .map((x) => `<tr><td>${x.label}</td><td>${x.n}</td><td>${Math.round(x.accuracy * 100)}%</td><td>${x.reactionMs ? Math.round(x.reactionMs) + ' ms' : '-'}</td><td>${Object.entries(x.confused).map(([k, v]) => `${ACTION_LABEL_TH[k as keyof typeof ACTION_LABEL_TH] ?? k}×${v}`).join(', ') || '-'}</td></tr>`)
    .join('');
  ui.panel.innerHTML = `
    <h2 style="margin-top:0">ผลการวัดจริงบนอุปกรณ์นี้</h2>
    <table>
      <tr><td>Render FPS (เฉลี่ย)</td><td>${m.renderFps}</td></tr>
      <tr><td>Tracking FPS</td><td>${m.trackingFps}</td></tr>
      <tr><td>Pose inference</td><td>${m.poseInferenceMsMean} ms (p95 ${m.poseInferenceMsP95})</td></tr>
      <tr><td>Hand inference</td><td>${m.handInferenceMsMean} ms</td></tr>
      <tr><td>Motion latency (ซอฟต์แวร์)</td><td>${m.softwareLatencyMsMean} ms (p95 ${m.softwareLatencyMsP95})</td></tr>
      <tr><td>เฟรมที่หาตัวไม่เจอ</td><td>${m.trackingLossPct}%</td></tr>
      <tr><td>ข้อมือสั่นตอนนิ่ง</td><td>${r.calibration.wristJitterMm?.toFixed(1) ?? '-'} มม.</td></tr>
      <tr><td>ประมวลผล</td><td>${r.camera.delegate ?? '-'} · ${r.camera.width ?? '?'}×${r.camera.height ?? '?'}</td></tr>
    </table>
    ${r.training ? `<h3>ความแม่นยำการตรวจท่า (Training): ${Math.round(r.training.overall * 100)}% จาก ${r.training.n} ครั้ง</h3><table><tr><th>ท่า</th><th>ครั้ง</th><th>ถูก</th><th>reaction</th><th>สับสนเป็น</th></tr>${rows}</table>` : ''}
    <p style="color:var(--dim)">Latency นี้ยังไม่รวมความหน่วงของเซ็นเซอร์กล้องและจอ</p>
    ${lastRecording ? '<button class="btn primary" id="btnShareRec">ส่งไฟล์บันทึกการเคลื่อนไหว (สำหรับปรับระบบ)</button>' : ''}
    <button class="btn" id="btnCopy">คัดลอกผลเป็น JSON</button>
    <button class="btn" id="btnClose">ปิด</button>`;
  ui.panel.classList.remove('hidden');
  $('btnCopy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildReport(), null, 2));
      $('btnCopy').textContent = 'คัดลอกแล้ว';
    } catch {
      $('btnCopy').textContent = 'คัดลอกไม่ได้ในเบราว์เซอร์นี้';
    }
  };
  $('btnClose').onclick = () => ui.panel.classList.add('hidden');
  const sr = document.getElementById('btnShareRec');
  if (sr && lastRecording) sr.onclick = () => shareFile(`fightverse-training-${Date.now()}.json`, lastRecording!);
}

function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
}

/** ส่งไฟล์ผ่านเมนูแชร์ของ iPhone (บันทึกลง ไฟล์ / AirDrop / แอปแชต) ถ้าไม่ได้ก็ดาวน์โหลด */
async function shareFile(name: string, text: string) {
  const file = new File([text], name, { type: 'application/json' });
  const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
  try {
    if (nav.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      return;
    }
  } catch (e) {
    if ((e as DOMException).name === 'AbortError') return;
  }
  download(name, text);
}

// ---------- ปุ่ม ----------
document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => (b.onclick = () => start(b.dataset.mode as Mode)));
$('btnCalib').onclick = () => !calibrating && calibrate(true);
$('btnCam').onclick = () => ui.cam.classList.toggle('hidden');
$('btnReport').onclick = () => showReport();
$('btnMenu').onclick = () => {
  ui.hud.classList.add('hidden');
  ui.menu.classList.remove('hidden');
  ui.panel.classList.add('hidden');
  delete ui.panel.dataset.shown;
  ui.prompt.textContent = '';
};
$('btnRec').onclick = () => {
  if (!recorder.recording) {
    recorder.start();
    $('btnRec').textContent = 'หยุดบันทึก';
  } else {
    const json = recorder.stop({ ...buildReport() });
    $('btnRec').textContent = 'บันทึก';
    lastRecording = json;
    shareFile(`fightverse-rec-${Date.now()}.json`, json);
  }
};

// สำหรับการทดสอบอัตโนมัติ (headless) และดีบัก
Object.assign(window, {
  __fv: {
    metrics,
    solver,
    get player() {
      return player;
    },
    get cpu() {
      return cpu;
    },
    get match() {
      return match;
    },
    get training() {
      return training;
    },
    get playerRig() {
      return playerRig;
    },
    get source() {
      return source;
    },
    report: buildReport,
    start,
    Vector3,
  },
});
const auto = params.get('autostart') as Mode | null;
if (auto) start(auto);

requestAnimationFrame(frame);
