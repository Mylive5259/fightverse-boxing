/** ประมาณมุมเงยของกล้องจากช่วงแย็บ/หมัดตรงในไฟล์บันทึก (ทิศแขนตอนเหยียดสุดในกรอบกล้อง) */
import { readFileSync } from 'node:fs';
import { it } from 'vitest';
import { BodySolver } from '../src/tracking/bodySolver';
const REC = process.env.REC;
it.skipIf(!REC)('pitch estimate', () => {
  const rec = JSON.parse(readFileSync(REC!, 'utf8'));
  const solver = new BodySolver();
  Object.assign(solver.calib, rec.meta.calibration, { cameraPitchDeg: 0, cameraAzimuthDeg: 0, guardForward: null });
  const prompts = rec.meta.prompts as { action: string; t: number }[];
  const out: string[] = [];
  for (const f of rec.frames) {
    const pose = solver.solve(f);
    if (!pose) continue;
    const pr = [...prompts].reverse().find((x) => x.t <= f.frameTime);
    for (const s of ['L', 'R'] as const) {
      const a = pose.arms[s];
      const d = a.upper.clone().multiplyScalar(0.29).add(a.fore.clone().multiplyScalar(0.32));
      const straight = a.upper.angleTo(a.fore) < 0.35 && d.length() > 0.55;
      if (straight && (pr?.action === 'jab' || pr?.action === 'cross')) {
        const n = d.clone().normalize();
        out.push(`${pr.action}\t${s}\tpitch ${((Math.atan2(n.y, n.z) * 180) / Math.PI).toFixed(0)}\tyaw ${((Math.atan2(-n.x, Math.hypot(n.y, n.z)) * 180) / Math.PI).toFixed(0)}`);
      }
    }
  }
  console.log(out.join('\n'));
});
