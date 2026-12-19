import { AmbientLight, Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, SRGBColorSpace, WebGLRenderer } from 'three';
import { BoxerRig } from '../src/character/boxerRig';
import { makeRestPose } from '../src/core/types';
import { makeTimeline, poseAt, timelineDuration } from './synthMotion';

// เรนเดอร์ "ผู้เล่นสังเคราะห์" มุมกล้องหน้ามือถือ (ไม่กลับด้าน) เพื่อสร้างวิดีโอทดสอบ
const canvas = document.getElementById('c') as HTMLCanvasElement;
const renderer = new WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.outputColorSpace = SRGBColorSpace;
const scene = new Scene();
scene.background = new Color(0xc9c4bc);
const wall = new Mesh(new PlaneGeometry(10, 6), new MeshStandardMaterial({ color: 0xd8d2c8 }));
wall.position.set(0, 2, -1.5);
scene.add(wall);
const floor = new Mesh(new PlaneGeometry(10, 10), new MeshStandardMaterial({ color: 0x8a7d6d }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
scene.add(new AmbientLight(0xffffff, 1.2));
const d = new DirectionalLight(0xffffff, 1.8);
d.position.set(0.5, 3, 3);
scene.add(d);
const rig = new BoxerRig({ skin: 0xc68e68, shorts: 0x2b2f3a, gloves: 0xc68e68, trim: 0x2b2f3a, shoes: 0x222222 });
for (const s of ['L', 'R'] as const) rig.glove[s].scale.setScalar(0.62);
scene.add(rig.root);
const cam = new PerspectiveCamera(60, 640 / 480, 0.05, 30);
// ?az=องศา : + = กล้องอยู่ทางซ้ายของผู้เล่น
const az = (Number(new URLSearchParams(location.search).get('az') ?? 0) * Math.PI) / 180;
cam.position.set(Math.sin(az) * 1.85, 1.3, Math.cos(az) * 1.85);
cam.lookAt(0, 1.2, 0);
const tl = makeTimeline();
const gtPose = makeRestPose();

Object.assign(window, {
  synth: {
    duration: timelineDuration(tl),
    renderAt(t: number) {
      const { pose, label } = poseAt(rig, tl, t, gtPose);
      rig.apply(pose, 0);
      renderer.render(scene, cam);
      return { label, jpg: canvas.toDataURL('image/jpeg', 0.92) };
    },
  },
});
