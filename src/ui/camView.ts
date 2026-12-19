import type { TrackingFrame } from '../core/types';

const LINKS: [number, number][] = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
  [15, 19], [15, 17], [16, 20], [16, 18], [0, 7], [0, 8],
];
const HAND_LINKS: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];

/** ภาพกล้องย่อพร้อมโครงกระดูกที่ตรวจจับได้ (แสดงแบบกระจกเพื่อให้ผู้เล่นดูง่าย) */
export function drawCamView(cv: HTMLCanvasElement, video: HTMLVideoElement, f: TrackingFrame | null) {
  const w = video.videoWidth || 640;
  const h = video.videoHeight || 480;
  const W = 320;
  const H = Math.round((W * h) / w);
  if (cv.width !== W || cv.height !== H) {
    cv.width = W;
    cv.height = H;
  }
  const g = cv.getContext('2d')!;
  g.save();
  g.translate(W, 0);
  g.scale(-1, 1);
  g.drawImage(video, 0, 0, W, H);
  if (f?.image) {
    const p = f.image;
    g.lineWidth = 3;
    g.strokeStyle = '#46e08a';
    for (const [a, b] of LINKS) {
      if ((p[a].v ?? 1) < 0.3 || (p[b].v ?? 1) < 0.3) continue;
      g.beginPath();
      g.moveTo(p[a].x * W, p[a].y * H);
      g.lineTo(p[b].x * W, p[b].y * H);
      g.stroke();
    }
    g.fillStyle = '#ffe066';
    for (const i of [0, 11, 12, 13, 14, 15, 16]) {
      g.beginPath();
      g.arc(p[i].x * W, p[i].y * H, 3.5, 0, Math.PI * 2);
      g.fill();
    }
  }
  for (const hand of f?.hands ?? []) {
    g.strokeStyle = hand.side === 'L' ? '#ff7a6b' : '#6ba2ff';
    g.lineWidth = 2;
    for (const [a, b] of HAND_LINKS) {
      g.beginPath();
      g.moveTo(hand.image[a].x * W, hand.image[a].y * H);
      g.lineTo(hand.image[b].x * W, hand.image[b].y * H);
      g.stroke();
    }
  }
  g.restore();
}
