import { clonePose, makeRestPose, type PoseTarget, type Side } from '../core/types';
import type { FighterController } from '../game/controllers';
import { decodePose, type NetTransport } from './protocol';

/**
 * ผู้เล่นฝั่งตรงข้ามในโหมดออนไลน์: รับท่าทางผ่านเครือข่ายแล้วแสดงย้อนหลังเล็กน้อย (interpolation buffer)
 * เพื่อให้การเคลื่อนไหวต่อเนื่องแม้แพ็กเก็ตมาไม่สม่ำเสมอ
 */
export class RemoteController implements FighterController {
  readonly kind = 'remote' as const;
  private buf: { time: number; pose: PoseTarget }[] = [];
  private out = makeRestPose();
  private clockOffset = 0;
  constructor(
    transport: NetTransport,
    private delayMs = 100,
  ) {
    transport.onMessage = (m) => {
      if (m.t === 'pose') {
        this.buf.push({ time: m.time, pose: decodePose(m.data) });
        if (this.buf.length > 30) this.buf.shift();
        if (this.clockOffset === 0) this.clockOffset = performance.now() - m.time;
      }
    };
  }

  update(): PoseTarget {
    const t = performance.now() - this.clockOffset - this.delayMs;
    let i = this.buf.findIndex((b) => b.time > t);
    if (i <= 0) return this.buf.length ? clonePose(this.buf[Math.max(0, this.buf.length - 1)].pose) : this.out;
    const a = this.buf[i - 1];
    const b = this.buf[i];
    const k = (t - a.time) / Math.max(1, b.time - a.time);
    const o = this.out;
    o.torsoOffset.lerpVectors(a.pose.torsoOffset, b.pose.torsoOffset, k);
    o.chest.slerpQuaternions(a.pose.chest, b.pose.chest, k);
    o.head.slerpQuaternions(a.pose.head, b.pose.head, k);
    for (const s of ['L', 'R'] as Side[]) {
      const A = a.pose.arms[s];
      const B = b.pose.arms[s];
      o.arms[s].upper.lerpVectors(A.upper, B.upper, k).normalize();
      o.arms[s].fore.lerpVectors(A.fore, B.fore, k).normalize();
      o.arms[s].bendAxis.lerpVectors(A.bendAxis, B.bendAxis, k).normalize();
      o.arms[s].hand = A.hand && B.hand ? A.hand.clone().slerp(B.hand, k) : B.hand;
    }
    return o;
  }
}
