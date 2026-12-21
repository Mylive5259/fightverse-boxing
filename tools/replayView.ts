import { AmbientLight, Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, WebGLRenderer, SRGBColorSpace } from 'three';
import { BoxerRig } from '../src/character/boxerRig';
import { clonePose, type TrackingFrame } from '../src/core/types';
import { FIGHT_DISTANCE } from '../src/game/scene';
import { PunchAssist } from '../src/retarget/punchAssist';
import { BodySolver } from '../src/tracking/bodySolver';

// มุมมองดีบัก: ซ้าย = โครงร่างจากกล้องจริง (ไม่กลับด้าน), กลาง = ตัวละครมองจากตำแหน่งกล้อง, ขวา = ตัวละครมองจากด้านข้าง
const params = new URLSearchParams(location.search);
const rec = await (await fetch(params.get('rec') ?? '/test-artifacts/rec2.json')).json();
const frames: TrackingFrame[] = rec.frames;
const prompts: { action: string | null; t: number }[] = rec.meta.prompts ?? [];
const solver = new BodySolver();
Object.assign(solver.calib, rec.meta.calibration);
solver.forwardGain = 1;
if (params.get('pitch')) solver.calib.cameraPitchDeg = Number(params.get('pitch'));
if (params.get('yaw')) solver.calib.cameraAzimuthDeg = Number(params.get('yaw'));
if (params.get('remap') === '0') solver.calib.guardForward = null;
const look = { skin: 0xd6a27a, shorts: 0xb3131b, gloves: 0xd8262e, trim: 0xf2f2f2, shoes: 0x1a1a1a };
const p = new BoxerRig(look);
const c = new BoxerRig({ ...look, shorts: 0x14306e, gloves: 0x2457d6 });
c.root.position.set(0, 0, FIGHT_DISTANCE);
c.root.rotation.y = Math.PI;
const assist = new PunchAssist(p, () => ({ head: c.headPos(), body: c.bodyPos() }));
assist.strength = Number(params.get('assist') ?? 0.85);
const scene = new Scene();
scene.background = new Color(0x2a2f3a);
scene.add(new AmbientLight(0xffffff, 1.3));
const dl = new DirectionalLight(0xffffff, 1.5);
dl.position.set(1, 3, 2);
scene.add(dl);
const floor = new Mesh(new PlaneGeometry(6, 6), new MeshStandardMaterial({ color: 0x555b66 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor, p.root);
const gl = document.getElementById('gl') as HTMLCanvasElement;
const renderer = new WebGLRenderer({ canvas: gl, antialias: true, preserveDrawingBuffer: true });
renderer.outputColorSpace = SRGBColorSpace;
renderer.setScissorTest(true);
const front = new PerspectiveCamera(50, 1, 0.05, 20);
front.position.set(0, 1.3, 2.2);
front.lookAt(0, 1.2, 0);
const side = new PerspectiveCamera(50, 1, 0.05, 20);
side.position.set(-2.4, 1.35, 0.35); // ด้านขวาของผู้เล่น
side.lookAt(0, 1.25, 0.35);
const sk = (document.getElementById('sk') as HTMLCanvasElement).getContext('2d')!;
const LINKS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [0, 11], [0, 12]];
let idx = -1;
let last = frames[0].frameTime;
function step(i: number) {
  const f = frames[i];
  const dt = Math.max((f.frameTime - last) / 1000, 1 / 60);
  last = f.frameTime;
  const pose0 = solver.solve(f);
  if (!pose0) return;
  const pose = assist.apply(clonePose(pose0), dt, f.frameTime);
  p.apply(pose, 0);
  if (params.get('constrain') !== '0') p.constrainGloves(c.obstacles());
}
function draw(i: number) {
  const f = frames[i];
  sk.fillStyle = '#222';
  sk.fillRect(0, 0, 300, 400);
  if (f.image) {
    const P = (k: number) => [f.image![k].x * 300, f.image![k].y * 400];
    sk.lineWidth = 4;
    for (const [a, b] of LINKS) {
      sk.strokeStyle = a === 11 || b === 13 || b === 15 ? '#ff6b5b' : b === 14 || b === 16 || a === 12 ? '#5b9bff' : '#9aa';
      sk.beginPath();
      sk.moveTo(...(P(a) as [number, number]));
      sk.lineTo(...(P(b) as [number, number]));
      sk.stroke();
    }
  }
  sk.fillStyle = '#ffe066';
  sk.font = '13px system-ui';
  sk.fillText('กล้องจริง (แดง=แขนซ้าย)', 6, 392);
  for (const [cam, x] of [[front, 0], [side, 300]] as const) {
    renderer.setViewport(x, 0, 300, 400);
    renderer.setScissor(x, 0, 300, 400);
    (cam as PerspectiveCamera).aspect = 300 / 400;
    (cam as PerspectiveCamera).updateProjectionMatrix();
    renderer.render(scene, cam as PerspectiveCamera);
  }
  const pr = [...prompts].reverse().find((x) => x.t <= f.frameTime);
  document.getElementById('lab')!.textContent = `t=${(f.frameTime / 1000).toFixed(2)}s  คำสั่ง: ${pr?.action ?? '-'}   AI: L ${assist.info.L.phase}/${assist.info.L.kind}  R ${assist.info.R.phase}/${assist.info.R.kind}`;
}
Object.assign(window, {
  rv: {
    count: frames.length,
    times: frames.map((f) => f.frameTime),
    prompts,
    renderAt(i: number) {
      while (idx < i) step(++idx);
      draw(i);
      return true;
    },
  },
});
