# FIGHTVERSE BOXING (prototype 0.1)

เกมมวยสากลต้นฉบับบนเว็บมือถือ ควบคุมด้วยร่างกายจริงผ่านกล้องหน้าเครื่องเดียว
Three.js + TypeScript + MediaPipe Pose/Hand Landmarker + WebRTC getUserMedia

## เริ่มใช้งาน
```bash
npm install
npm run copy-wasm      # คัดลอก WASM ของ MediaPipe
npm run fetch-models   # ดาวน์โหลดโมเดลทางการจาก Google ไป public/models
npm run dev            # https://<IP>:5173 (HTTPS self-signed สำหรับเปิดบนมือถือในวง Wi-Fi)
npm test               # unit tests
npm run build          # dist/ สำหรับโฮสต์ HTTPS
npm run build:static   # dist-static/ แบบ path สัมพัทธ์ (วางใต้โฟลเดอร์ย่อยได้)
npm run backup -- <label>   # สำรองโปรเจกต์ไป ../fightverse-boxing-backups/ ก่อนแก้ไข
```

## โครงสร้าง
| โฟลเดอร์ | หน้าที่ |
|---|---|
| `src/tracking/` | กล้อง, MediaPipe (GPU→CPU fallback), One-Euro filter, `BodySolver` (landmark → ท่าตัวละคร), คาลิเบรต, บันทึก/เล่นซ้ำ |
| `src/character/boxerRig.ts` | นักมวย procedural + **Live Motion Retargeting** (หมุนกระดูกตามทิศแขน/ลำตัวจริงทุกเฟรม) + IK ขาให้ยืนอยู่กับที่ |
| `src/combat/` | ตรวจจับท่า, ระบบชนนวม–เป้า (โดน/บล็อก/หลบ), Health/Stamina/Stun |
| `src/game/` | เวที/กล้อง Third-Person, AI (IK แบบเรียลไทม์), กติกา Round/Knockdown/KO/TKO/คะแนน, Training Mode |
| `src/net/` | โครงสำหรับ Online 1v1 (โปรโตคอล 80 ไบต์/เฟรม, RemoteController) — ดู `docs/ONLINE_DESIGN.md` |
| `tools/` | วิดีโอหุ่นสังเคราะห์ + หน้าวัดความแม่นยำเทียบ ground truth |

## หลักการสำคัญ
- **ไม่มีแอนิเมชันสำเร็จรูปสำหรับผู้เล่น**: ทุกเฟรม ทิศต้นแขน/ปลายแขน/มือ/การบิดลำตัว/slip/duck มาจากกล้องโดยตรง
  การ "ตรวจจับหมัด" ใช้แค่จัดประเภทท่าเพื่อสถิติ/สแตมินา/Training — ความเสียหายมาจากการที่นวมไปชนเป้าจริง
- **ไม่มีระบบเดิน**: ระยะห่างนักมวยคงที่ 0.66 ม., เท้ายึดด้วย IK
- **ความลึกจากกล้องเดียว**: ใช้ตำแหน่งในภาพ + ความยาวแขนที่คาลิเบรต (ท่า T) + แบบจำลองกล้อง pinhole แก้หาความลึกของศอก/ข้อมือ
- **มุมกล้อง**: ตั้งเฉียง ~30° ทางมือนำ ช่วยเรื่องหมัดตรง (ดูผลวัดด้านล่าง)

## สถานะ (19 ธ.ค. 2026)
| ส่วน | สร้างแล้ว | ทดสอบแล้ว | ยังไม่ได้ทดสอบ |
|---|---|---|---|
| Camera + MediaPipe tracking | ✓ | Chrome headless (กล้องปลอม/วิดีโอ) | **Safari iPhone 13, Chrome Android จริง** |
| Live Motion Retargeting | ✓ | unit tests + วิดีโอสังเคราะห์ | ผู้เล่นจริง |
| สนาม/ตัวละคร Third-Person | ✓ | เรนเดอร์ใน Chrome | ความลื่นบนมือถือ |
| ระบบต่อสู้/กติกา | ✓ | unit tests 28 รายการผ่าน | สมดุลเกมกับผู้เล่นจริง |
| Training Mode | ✓ | รันได้ (ต้องมีคนจริงทำตามคำสั่ง) | ความแม่นยำกับคนจริง |
| Online 1v1 | โครงสร้าง | encode/decode | ยังไม่มีเซิร์ฟเวอร์ |

### ผลวัดจริงในเครื่องทดสอบ (คลาวด์ CPU 2 คอร์, ไม่มี GPU — ไม่ใช่ตัวแทนมือถือ)
- Pose inference (CPU, WASM): ~37–43 ms/เฟรม, Hand: ~67 ms
- Software motion latency (เฟรมกล้องพร้อม → ขึ้นจอ): ~42 ms เฉลี่ย, p95 ~56 ms (ไม่รวมเซ็นเซอร์/จอ)
- Render FPS ในเครื่องนี้ 7 FPS (เรนเดอร์แบบซอฟต์แวร์) — ต้องวัดบน iPhone จริง

### ความแม่นยำกับวิดีโอหุ่นสังเคราะห์ (MediaPipe จริง, 1,341 เฟรม/ชุด)
| มุมกล้อง | หาตัวเจอ | error ตำแหน่งนวม (median) | error ศีรษะ | รู้จำท่าถูก |
|---|---|---|---|---|
| ตรงหน้า | 100% | 17.7 ซม. | 1.7 ซม. | 33% (9/27) |
| เฉียงซ้าย 30° | 100% | 15.8 ซม. | 1.7 ซม. | **56% (15/27)** |
| เฉียงขวา 30° | 100% | 20.3 ซม. | 1.6 ซม. | 41% (11/27) |

Slip ซ้าย/ขวา และ Duck ถูก 100% ทุกมุม; หมัดตรงที่พุ่งเข้าหากล้องเป็นจุดอ่อนหลัก (MediaPipe ประเมินความลึกต่ำ)
ไฟล์ผลดิบ: `docs/measurement_*.txt` — **หุ่นสังเคราะห์ไม่ใช่คนจริง** ตัวเลขนี้ใช้เปรียบเทียบอัลกอริทึมเท่านั้น
