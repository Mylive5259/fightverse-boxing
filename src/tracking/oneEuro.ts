/**
 * One Euro Filter (Casiez et al. 2012) — ลดสั่นตอนอยู่นิ่ง แต่หน่วงน้อยตอนขยับเร็ว (เช่น ตอนต่อยหมัด)
 */
class LowPass {
  private y = 0;
  private init = false;
  filter(x: number, alpha: number): number {
    if (!this.init) {
      this.init = true;
      this.y = x;
      return x;
    }
    this.y = alpha * x + (1 - alpha) * this.y;
    return this.y;
  }
  last() {
    return this.y;
  }
  reset() {
    this.init = false;
  }
}

const alphaOf = (cutoff: number, dt: number) => {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
};

export class OneEuro {
  private x = new LowPass();
  private dx = new LowPass();
  private lastT = -1;
  constructor(
    public minCutoff = 1.5,
    public beta = 0.5,
    public dCutoff = 1.0,
  ) {}
  filter(value: number, tSec: number): number {
    if (this.lastT < 0 || tSec <= this.lastT) {
      this.lastT = tSec;
      this.dx.filter(0, 1);
      return this.x.filter(value, 1);
    }
    const dt = Math.min(tSec - this.lastT, 0.25);
    this.lastT = tSec;
    const prev = this.x.last();
    const edx = this.dx.filter((value - prev) / dt, alphaOf(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    return this.x.filter(value, alphaOf(cutoff, dt));
  }
  reset() {
    this.x.reset();
    this.dx.reset();
    this.lastT = -1;
  }
}

/** กรองชุด landmark (x,y,z) ทั้งชุด */
export class LandmarkFilter {
  private filters: OneEuro[][] = [];
  constructor(
    private minCutoff: number,
    private beta: number,
  ) {}
  apply<T extends { x: number; y: number; z: number }>(pts: T[], tSec: number): T[] {
    while (this.filters.length < pts.length) {
      this.filters.push([0, 1, 2].map(() => new OneEuro(this.minCutoff, this.beta)));
    }
    return pts.map((p, i) => {
      const f = this.filters[i];
      return { ...p, x: f[0].filter(p.x, tSec), y: f[1].filter(p.y, tSec), z: f[2].filter(p.z, tSec) };
    });
  }
  reset() {
    this.filters.forEach((fs) => fs.forEach((f) => f.reset()));
  }
}
