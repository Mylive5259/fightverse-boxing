// คัดลอกไฟล์ WASM ของ MediaPipe (เฉพาะ vision) มาเสิร์ฟเองใน public/ (ไม่พึ่ง CDN ตอนรันจริง)
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(root, 'node_modules/@mediapipe/tasks-vision/wasm');
const dst = resolve(root, 'public/mediapipe-wasm');
rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });
for (const f of readdirSync(src)) if (f.startsWith('vision_wasm_internal')) copyFileSync(resolve(src, f), resolve(dst, f));
console.log('copied MediaPipe vision wasm ->', dst);
