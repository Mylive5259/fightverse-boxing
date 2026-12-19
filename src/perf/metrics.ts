/**
 * วัดผลจริงขณะเล่น: FPS การเรนเดอร์, FPS การติดตาม, เวลา inference, Motion Latency (ส่วนซอฟต์แวร์)
 *
 * Motion latency ที่วัดได้ในเบราว์เซอร์ = เวลาตั้งแต่เฟรมกล้องพร้อม (captureTime/presentationTime)
 * จนถึงเฟรมที่ท่านั้นถูกวาดบนจอ (+1 refresh โดยประมาณ)
 * ยังไม่รวมความหน่วงของเซ็นเซอร์กล้องและจอ — ต้องวัดด้วยกล้อง slow-motion (ดู docs/TESTING.md)
 */
export class Rolling {
  private a: number[] = [];
  constructor(private n = 120) {}
  push(v: number) {
    this.a.push(v);
    if (this.a.length > this.n) this.a.shift();
  }
  get mean() {
    return this.a.length ? this.a.reduce((x, y) => x + y, 0) / this.a.length : 0;
  }
  pct(p: number) {
    if (!this.a.length) return 0;
    const b = [...this.a].sort((x, y) => x - y);
    return b[Math.min(b.length - 1, Math.floor(b.length * p))];
  }
  get count() {
    return this.a.length;
  }
  values() {
    return [...this.a];
  }
}

export class Metrics {
  renderDt = new Rolling(120);
  trackDt = new Rolling(60);
  poseMs = new Rolling(60);
  handMs = new Rolling(60);
  latency = new Rolling(120);
  confidence = new Rolling(120);
  private lastTrackT = 0;
  trackedFrames = 0;
  lostFrames = 0;
  /** ทั้งหมดตลอดเซสชัน สำหรับรายงาน */
  all = { render: new Rolling(100000), latency: new Rolling(100000), pose: new Rolling(100000), track: new Rolling(100000) };

  onRender(dtMs: number) {
    this.renderDt.push(dtMs);
    this.all.render.push(dtMs);
  }

  onTrack(frameTime: number, poseMs: number, handMs: number, found: boolean, conf: number) {
    if (this.lastTrackT > 0) {
      const d = frameTime - this.lastTrackT;
      if (d > 0 && d < 1000) {
        this.trackDt.push(d);
        this.all.track.push(d);
      }
    }
    this.lastTrackT = frameTime;
    this.poseMs.push(poseMs);
    this.all.pose.push(poseMs);
    if (handMs > 0) this.handMs.push(handMs);
    if (found) {
      this.trackedFrames++;
      this.confidence.push(conf);
    } else this.lostFrames++;
  }

  onLatency(ms: number) {
    if (ms > 0 && ms < 2000) {
      this.latency.push(ms);
      this.all.latency.push(ms);
    }
  }

  get fps() {
    return this.renderDt.mean > 0 ? 1000 / this.renderDt.mean : 0;
  }
  get trackFps() {
    return this.trackDt.mean > 0 ? 1000 / this.trackDt.mean : 0;
  }

  report() {
    const r = (x: number) => Math.round(x * 10) / 10;
    const fps = (x: Rolling) => (x.mean > 0 ? r(1000 / x.mean) : 0);
    return {
      renderFps: fps(this.all.render),
      renderFrameMsP95: r(this.all.render.pct(0.95)),
      trackingFps: fps(this.all.track),
      poseInferenceMsMean: r(this.all.pose.mean),
      poseInferenceMsP95: r(this.all.pose.pct(0.95)),
      handInferenceMsMean: r(this.handMs.mean),
      softwareLatencyMsMean: r(this.all.latency.mean),
      softwareLatencyMsP95: r(this.all.latency.pct(0.95)),
      trackedFrames: this.trackedFrames,
      lostFrames: this.lostFrames,
      trackingLossPct: r((100 * this.lostFrames) / Math.max(1, this.trackedFrames + this.lostFrames)),
      meanConfidence: r(this.confidence.mean * 100) / 100,
      samples: this.all.render.count,
    };
  }
}
