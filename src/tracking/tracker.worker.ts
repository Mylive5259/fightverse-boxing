/// <reference lib="webworker" />
/**
 * MediaPipe ใน Web Worker — แยกงาน AI ตรวจท่าออกจาก thread ที่วาดภาพ
 * เพื่อให้เกมเรนเดอร์ได้ลื่น (เป้าหมาย 60 FPS) แม้ inference ใช้เวลา 30–45 ms ต่อเฟรม
 * ต้อง build เป็น classic worker (vite: worker.format = 'iife') เพราะ MediaPipe ใช้ importScripts
 */
import { FilesetResolver, HandLandmarker, PoseLandmarker, type Landmark, type NormalizedLandmark } from '@mediapipe/tasks-vision';

type ModelRef = { modelAssetPath: string } | { modelAssetBuffer: Uint8Array };

export type WorkerIn =
  | { type: 'init'; wasmBase: string; pose: ModelRef; hand: ModelRef | null; delegate: 'GPU' | 'CPU' }
  | { type: 'frame'; id: number; bitmap: ImageBitmap; ts: number; doHands: boolean };

export type WorkerOut =
  | { type: 'ready'; delegate: 'GPU' | 'CPU'; note: string }
  | { type: 'error'; message: string }
  | {
      type: 'result';
      id: number;
      world: Landmark[] | null;
      image: NormalizedLandmark[] | null;
      hands: { image: NormalizedLandmark[][]; world: Landmark[][]; scores: number[] } | null;
      poseMs: number;
      handMs: number;
    };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
let pose: PoseLandmarker | null = null;
let hands: HandLandmarker | null = null;
const post = (m: WorkerOut) => ctx.postMessage(m);

ctx.onmessage = async (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      const fileset = await FilesetResolver.forVisionTasks(m.wasmBase);
      const make = async (delegate: 'GPU' | 'CPU') => {
        const p = await PoseLandmarker.createFromOptions(fileset, {
          baseOptions: { ...m.pose, delegate },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
        const h = m.hand
          ? await HandLandmarker.createFromOptions(fileset, {
              baseOptions: { ...m.hand, delegate },
              runningMode: 'VIDEO',
              numHands: 2,
              minHandDetectionConfidence: 0.5,
              minHandPresenceConfidence: 0.5,
              minTrackingConfidence: 0.5,
            })
          : null;
        return { p, h };
      };
      let used: 'GPU' | 'CPU' = m.delegate;
      let note = '';
      let r;
      try {
        r = await make(m.delegate);
      } catch (err) {
        if (m.delegate === 'CPU') throw err;
        note = `GPU ใช้ไม่ได้ใน worker (${(err as Error).message}) — ใช้ CPU`;
        used = 'CPU';
        r = await make('CPU');
      }
      pose = r.p;
      hands = r.h;
      post({ type: 'ready', delegate: used, note });
    } catch (err) {
      post({ type: 'error', message: (err as Error).message ?? String(err) });
    }
    return;
  }
  if (m.type === 'frame') {
    try {
      if (!pose) throw new Error('not ready');
      const t0 = performance.now();
      const pr = pose.detectForVideo(m.bitmap, m.ts);
      const poseMs = performance.now() - t0;
      const world = pr.worldLandmarks[0] ?? null;
      const image = pr.landmarks[0] ?? null;
      pr.close();
      let handOut = null;
      let handMs = 0;
      if (hands && m.doHands && image) {
        const h0 = performance.now();
        const hr = hands.detectForVideo(m.bitmap, m.ts);
        handMs = performance.now() - h0;
        handOut = { image: hr.landmarks, world: hr.worldLandmarks, scores: hr.handedness.map((h) => h[0]?.score ?? 0) };
      }
      post({ type: 'result', id: m.id, world, image, hands: handOut, poseMs, handMs });
    } catch (err) {
      post({ type: 'error', message: (err as Error).message ?? String(err) });
    } finally {
      m.bitmap.close();
    }
  }
};
