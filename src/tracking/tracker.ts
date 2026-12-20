import { FilesetResolver, HandLandmarker, PoseLandmarker, type Landmark, type NormalizedLandmark } from '@mediapipe/tasks-vision';
import { POSE, type HandObservation, type P3, type Side, type TrackingFrame } from '../core/types';
import type { WorkerIn, WorkerOut } from './tracker.worker';

export interface TrackerOptions {
  /** ตรวจมือทุก N เฟรม (1 = ทุกเฟรม, 0 = ปิด) — มือช่วยเรื่องทิศกำปั้น แต่กินเวลา */
  handsEvery: number;
  delegate: 'GPU' | 'CPU';
  poseModel: 'lite' | 'full';
  /** รัน MediaPipe ใน Web Worker (ไม่บล็อกการเรนเดอร์) */
  worker: boolean;
}

export interface TrackingSource {
  readonly kind: 'camera' | 'replay';
  latest(): TrackingFrame | null;
  /** เรียกทุกครั้งที่มีผลเฟรมใหม่ */
  onFrame: ((f: TrackingFrame) => void) | null;
  stop(): void;
}

const OFFICIAL = {
  lite: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task',
  full: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task',
  hand: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task',
};

const base = () => import.meta.env.BASE_URL;

type ModelRef = { modelAssetPath: string } | { modelAssetBuffer: Uint8Array };

/**
 * ลำดับการหาโมเดล: 1) public/models/*.task ที่เสิร์ฟเอง  2) *.task.b64.txt (สำหรับโฮสต์ที่ไม่เสิร์ฟไฟล์ .task)
 * 3) ดาวน์โหลดจาก Google โดยตรง
 */
async function resolveModel(file: string, fallback: string): Promise<{ ref: ModelRef; source: string }> {
  const local = `${base()}models/${file}`;
  const isBinary = (r: Response) => r.ok && !(r.headers.get('content-type') ?? '').includes('text/html');
  try {
    const r = await fetch(local, { method: 'HEAD' });
    if (isBinary(r)) return { ref: { modelAssetPath: local }, source: 'self-hosted' };
  } catch {
    /* ignore */
  }
  try {
    const r = await fetch(`${local}.b64.txt`);
    if (r.ok && !(r.headers.get('content-type') ?? '').includes('text/html')) {
      const b64 = (await r.text()).trim();
      const bin = atob(b64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      return { ref: { modelAssetBuffer: buf }, source: 'self-hosted (b64)' };
    }
  } catch {
    /* ignore */
  }
  return { ref: { modelAssetPath: fallback }, source: 'Google CDN' };
}

const toP3 = (l: Landmark | NormalizedLandmark): P3 => ({ x: l.x, y: l.y, z: l.z, v: l.visibility ?? 1 });

export class CameraTracker implements TrackingSource {
  readonly kind = 'camera' as const;
  onFrame: ((f: TrackingFrame) => void) | null = null;
  delegateInUse: 'GPU' | 'CPU' = 'CPU';
  modelSource = '';
  private pose!: PoseLandmarker;
  private hands: HandLandmarker | null = null;
  private last: TrackingFrame | null = null;
  private running = false;
  private lastTs = 0;
  private frameIdx = 0;
  private lastVideoTime = -1;
  private errors = 0;
  private lastHands: HandObservation[] = [];
  /** โหมด worker */
  private worker: Worker | null = null;
  private busy = false;
  private busySince = 0;
  private nextId = 0;
  private pendingFrameTime = 0;
  /** จำนวนเฟรมกล้องที่ข้ามเพราะ AI ยังทำเฟรมก่อนไม่เสร็จ (ทิ้งเฟรมเพื่อลด latency) */
  droppedFrames = 0;
  threadMode: 'worker' | 'main' = 'main';

  private constructor(
    private video: HTMLVideoElement,
    private opts: TrackerOptions,
  ) {}

  static async create(video: HTMLVideoElement, opts: TrackerOptions, log: (s: string) => void): Promise<CameraTracker> {
    const t = new CameraTracker(video, opts);
    await t.init(log);
    return t;
  }

  private async init(log: (s: string) => void) {
    if (this.opts.worker && typeof Worker !== 'undefined' && typeof createImageBitmap === 'function') {
      try {
        await this.initWorker(log);
        return;
      } catch (e) {
        log(`Worker ใช้ไม่ได้ (${(e as Error).message}) — ใช้ main thread`);
        this.worker?.terminate();
        this.worker = null;
      }
    }
    log('กำลังโหลด MediaPipe WASM…');
    const fileset = await FilesetResolver.forVisionTasks(`${base()}mediapipe-wasm`);
    const poseFile = this.opts.poseModel === 'full' ? 'pose_landmarker_full.task' : 'pose_landmarker_lite.task';
    log('กำลังโหลดไฟล์โมเดล…');
    const poseM = await resolveModel(poseFile, OFFICIAL[this.opts.poseModel]);
    const handM = this.opts.handsEvery > 0 ? await resolveModel('hand_landmarker.task', OFFICIAL.hand) : null;
    this.modelSource = poseM.source;
    const make = async (delegate: 'GPU' | 'CPU') => {
      log(`กำลังโหลดโมเดล Pose (${this.opts.poseModel}, ${delegate})…`);
      const pose = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { ...poseM.ref, delegate },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      let hands: HandLandmarker | null = null;
      if (this.opts.handsEvery > 0) {
        log(`กำลังโหลดโมเดล Hand (${delegate})…`);
        hands = await HandLandmarker.createFromOptions(fileset, {
          baseOptions: { ...handM!.ref, delegate },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.5,
          minHandPresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
      }
      return { pose, hands };
    };
    let r;
    if (this.opts.delegate === 'GPU') {
      try {
        r = await make('GPU');
        this.delegateInUse = 'GPU';
      } catch (e) {
        log(`GPU delegate ใช้ไม่ได้ (${(e as Error).message}) — สลับไป CPU`);
        r = await make('CPU');
        this.delegateInUse = 'CPU';
      }
    } else {
      r = await make('CPU');
      this.delegateInUse = 'CPU';
    }
    this.pose = r.pose;
    this.hands = r.hands;
  }

  private async initWorker(log: (s: string) => void) {
    log('กำลังเริ่ม AI ตรวจท่าแบบเบื้องหลัง (Web Worker)…');
    const poseFile = this.opts.poseModel === 'full' ? 'pose_landmarker_full.task' : 'pose_landmarker_lite.task';
    const poseM = await resolveModel(poseFile, OFFICIAL[this.opts.poseModel]);
    const handM = this.opts.handsEvery > 0 ? await resolveModel('hand_landmarker.task', OFFICIAL.hand) : null;
    this.modelSource = poseM.source + ' · worker';
    const abs = (r: { modelAssetPath: string } | { modelAssetBuffer: Uint8Array }) =>
      'modelAssetPath' in r ? { modelAssetPath: new URL(r.modelAssetPath, location.href).href } : r;
    const w = new Worker(new URL('./tracker.worker.ts', import.meta.url));
    this.worker = w;
    const ready = await new Promise<{ delegate: 'GPU' | 'CPU'; note: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 60000);
      w.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error(e.message || 'worker error'));
      };
      w.onmessage = (e: MessageEvent<WorkerOut>) => {
        if (e.data.type === 'ready') {
          clearTimeout(timer);
          resolve(e.data);
        } else if (e.data.type === 'error') {
          clearTimeout(timer);
          reject(new Error(e.data.message));
        }
      };
      const msg: WorkerIn = {
        type: 'init',
        wasmBase: new URL(`${base()}mediapipe-wasm`, location.href).href,
        pose: abs(poseM.ref),
        hand: handM ? abs(handM.ref) : null,
        delegate: this.opts.delegate,
      };
      w.postMessage(msg);
    });
    if (ready.note) log(ready.note);
    this.delegateInUse = ready.delegate;
    this.threadMode = 'worker';
    w.onmessage = (e: MessageEvent<WorkerOut>) => this.onWorkerMessage(e.data);
  }

  private onWorkerMessage(m: WorkerOut) {
    if (m.type === 'error') {
      this.busy = false;
      this.errors++;
      return;
    }
    if (m.type !== 'result') return;
    this.busy = false;
    this.errors = 0;
    const world = m.world?.map(toP3) ?? null;
    const image = m.image?.map(toP3) ?? null;
    if (m.hands) this.lastHands = image ? matchHands(image, m.hands.image, m.hands.world, m.hands.scores) : [];
    else if (!image) this.lastHands = [];
    const f: TrackingFrame = {
      frameTime: this.pendingFrameTime,
      doneTime: performance.now(),
      poseMs: m.poseMs,
      handMs: m.handMs,
      world,
      image,
      hands: this.lastHands,
      videoWidth: this.video.videoWidth,
      videoHeight: this.video.videoHeight,
    };
    this.last = f;
    this.onFrame?.(f);
  }

  /** ส่งเฟรมให้ worker — ถ้ายังทำเฟรมก่อนไม่เสร็จ ทิ้งเฟรมนี้ (ได้ภาพล่าสุดเสมอ ไม่เกิดคิวสะสม) */
  private processWorker(frameTime: number) {
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return;
    const now = performance.now();
    if (this.busy && now - this.busySince < 1000) {
      this.droppedFrames++;
      return;
    }
    let ts = now;
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    this.frameIdx++;
    this.busy = true;
    this.busySince = now;
    this.pendingFrameTime = frameTime;
    const id = ++this.nextId;
    const doHands = this.opts.handsEvery > 0 && this.frameIdx % this.opts.handsEvery === 0;
    createImageBitmap(this.video)
      .then((bitmap) => {
        const msg: WorkerIn = { type: 'frame', id, bitmap, ts, doHands };
        this.worker!.postMessage(msg, [bitmap]);
      })
      .catch(() => {
        this.busy = false;
      });
  }

  start() {
    this.running = true;
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta: { captureTime?: number; presentationTime?: number; mediaTime: number }) => void) => number;
    };
    if (typeof v.requestVideoFrameCallback === 'function') {
      const step = (now: number, meta: { captureTime?: number; presentationTime?: number; mediaTime: number }) => {
        if (!this.running) return;
        // captureTime (Chrome) = ตอนเซ็นเซอร์จับภาพ; presentationTime = ตอนเฟรมพร้อมแสดง
        const ft = meta.captureTime && meta.captureTime > 0 ? meta.captureTime : meta.presentationTime ?? now;
        if (this.worker) this.processWorker(ft);
        else this.process(ft);
        v.requestVideoFrameCallback!(step);
      };
      v.requestVideoFrameCallback(step);
    } else {
      const loop = () => {
        if (!this.running) return;
        if (this.video.currentTime !== this.lastVideoTime) {
          this.lastVideoTime = this.video.currentTime;
          if (this.worker) this.processWorker(performance.now());
          else this.process(performance.now());
        }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }
  }

  private process(frameTime: number) {
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return;
    let ts = performance.now();
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    this.frameIdx++;
    try {
      const t0 = performance.now();
      const pr = this.pose.detectForVideo(this.video, ts);
      const t1 = performance.now();
      const world = pr.worldLandmarks[0]?.map(toP3) ?? null;
      const image = pr.landmarks[0]?.map(toP3) ?? null;
      pr.close();
      let handMs = 0;
      if (this.hands && this.opts.handsEvery > 0 && this.frameIdx % this.opts.handsEvery === 0) {
        const h0 = performance.now();
        const hr = this.hands.detectForVideo(this.video, ts);
        handMs = performance.now() - h0;
        this.lastHands = image ? matchHands(image, hr.landmarks, hr.worldLandmarks, hr.handedness.map((h) => h[0]?.score ?? 0)) : [];
      } else if (!image) {
        this.lastHands = [];
      }
      const f: TrackingFrame = {
        frameTime,
        doneTime: performance.now(),
        poseMs: t1 - t0,
        handMs,
        world,
        image,
        hands: this.lastHands,
        videoWidth: this.video.videoWidth,
        videoHeight: this.video.videoHeight,
      };
      this.last = f;
      this.errors = 0;
      this.onFrame?.(f);
    } catch (e) {
      this.errors++;
      console.error('tracking error', e);
      if (this.errors > 30) {
        this.running = false;
        throw e;
      }
    }
  }

  latest() {
    return this.last;
  }

  stop() {
    this.running = false;
    this.worker?.terminate();
    this.pose?.close();
    this.hands?.close();
  }
}

/**
 * จับคู่มือที่ตรวจเจอกับข้อมือของ Pose ด้วยระยะในภาพ
 * (ไม่ใช้ label handedness เพราะกล้องหน้า/การกลับภาพทำให้สับสนซ้ายขวาได้)
 */
export function matchHands(
  poseImage: P3[],
  handsImage: NormalizedLandmark[][],
  handsWorld: Landmark[][],
  scores: number[],
): HandObservation[] {
  const wrists: Record<Side, P3> = { L: poseImage[POSE.L_WRIST], R: poseImage[POSE.R_WRIST] };
  const out: HandObservation[] = [];
  const used = new Set<Side>();
  const cands = handsImage.map((h, i) => ({ i, w: h[0] }));
  const pairs: { i: number; side: Side; d: number }[] = [];
  for (const c of cands) {
    for (const side of ['L', 'R'] as Side[]) {
      const d = Math.hypot(c.w.x - wrists[side].x, c.w.y - wrists[side].y);
      pairs.push({ i: c.i, side, d });
    }
  }
  pairs.sort((a, b) => a.d - b.d);
  const usedHand = new Set<number>();
  for (const p of pairs) {
    if (used.has(p.side) || usedHand.has(p.i) || p.d > 0.15) continue;
    used.add(p.side);
    usedHand.add(p.i);
    out.push({ side: p.side, image: handsImage[p.i].map(toP3), world: handsWorld[p.i].map(toP3), score: scores[p.i] });
  }
  return out;
}
