import {
  ACESFilmicToneMapping,
  BoxGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SRGBColorSpace,
  SpotLight,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';

export const RING_HALF = 3.0;
/** ระยะห่างระหว่างนักมวยสองคน (คงที่ เพราะเกมไม่มีการเดิน) */
export const FIGHT_DISTANCE = 0.82;

export class Arena {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(55, 1, 0.05, 60);
  readonly renderer: WebGLRenderer;
  private shake = 0;
  /** ความละเอียดการเรนเดอร์ปัจจุบัน (ปรับอัตโนมัติเพื่อรักษา FPS) */
  pixelRatio = 1;
  private maxRatio = 1;
  private adaptT = 0;
  private camBase = new Vector3(-0.8, 1.95, -1.75);
  private lookAt = new Vector3(0, 1.38, FIGHT_DISTANCE * 0.55);

  constructor(canvas: HTMLCanvasElement, opts: { lowPower: boolean }) {
    this.renderer = new WebGLRenderer({ canvas, antialias: !opts.lowPower, powerPreference: 'high-performance' });
    this.maxRatio = Math.min(window.devicePixelRatio, opts.lowPower ? 1.5 : 2);
    this.pixelRatio = this.maxRatio;
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    this.scene.background = new Color(0x07080c);
    this.scene.fog = new Fog(0x07080c, 8, 22);
    this.buildLights(opts.lowPower);
    this.buildRing();
    this.buildCrowd();
  }

  private buildLights(low: boolean) {
    this.scene.add(new HemisphereLight(0xbfd4ff, 0x20140c, 0.9));
    const key = new DirectionalLight(0xffffff, 1.6);
    key.position.set(1.5, 6, -1.5);
    key.castShadow = true;
    key.shadow.mapSize.set(low ? 512 : 1024, low ? 512 : 1024);
    const c = key.shadow.camera;
    c.left = -2;
    c.right = 2;
    c.top = 2;
    c.bottom = -2;
    c.near = 1;
    c.far = 12;
    key.target.position.set(0, 1, FIGHT_DISTANCE / 2);
    this.scene.add(key, key.target);
    const spot = new SpotLight(0xfff2dd, 30, 14, 0.55, 0.5);
    spot.position.set(0, 7, FIGHT_DISTANCE / 2);
    spot.target.position.set(0, 0, FIGHT_DISTANCE / 2);
    this.scene.add(spot, spot.target);
  }

  private buildRing() {
    const ring = new Group();
    ring.position.set(0, 0, FIGHT_DISTANCE / 2);
    // พื้นผ้าใบพร้อมโลโก้ (texture สร้างจาก canvas)
    const cv = document.createElement('canvas');
    cv.width = cv.height = 512;
    const g = cv.getContext('2d')!;
    g.fillStyle = '#2b3d6b';
    g.fillRect(0, 0, 512, 512);
    g.fillStyle = 'rgba(255,255,255,0.08)';
    g.beginPath();
    g.arc(256, 256, 150, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.75)';
    g.font = 'bold 54px system-ui, sans-serif';
    g.textAlign = 'center';
    g.fillText('FIGHTVERSE', 256, 250);
    g.font = 'bold 34px system-ui, sans-serif';
    g.fillText('BOXING', 256, 300);
    const tex = new CanvasTexture(cv);
    tex.colorSpace = SRGBColorSpace;
    const floor = new Mesh(new PlaneGeometry(RING_HALF * 2, RING_HALF * 2), new MeshStandardMaterial({ map: tex, roughness: 0.9 }));
    // หมุน 180° รอบแกนตั้งของพื้น ให้อ่านโลโก้ได้จากมุมกล้องด้านหลังผู้เล่น
    floor.rotation.set(-Math.PI / 2, 0, Math.PI);
    floor.receiveShadow = true;
    ring.add(floor);
    const apron = new Mesh(new BoxGeometry(RING_HALF * 2 + 0.6, 0.9, RING_HALF * 2 + 0.6), new MeshStandardMaterial({ color: 0x111522, roughness: 0.8 }));
    apron.position.y = -0.46;
    ring.add(apron);
    const postMat = new MeshStandardMaterial({ color: 0xb8bcc6, metalness: 0.6, roughness: 0.35 });
    const ropeMats = [0xd8262e, 0xf2f2f2, 0x2a5bd8].map((c) => new MeshStandardMaterial({ color: c, roughness: 0.5 }));
    const corners = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ].map(([x, z]) => new Vector3(x * RING_HALF, 0, z * RING_HALF));
    for (const c of corners) {
      const post = new Mesh(new CylinderGeometry(0.06, 0.06, 1.5, 10), postMat);
      post.position.set(c.x, 0.75, c.z);
      ring.add(post);
    }
    for (let i = 0; i < 4; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 4];
      const len = a.distanceTo(b);
      for (let k = 0; k < 3; k++) {
        const rope = new Mesh(new CylinderGeometry(0.025, 0.025, len, 6), ropeMats[k]);
        rope.position.set((a.x + b.x) / 2, 0.5 + k * 0.38, (a.z + b.z) / 2);
        // เชือกวิ่งตามแกน X หรือ Z (cylinder ตั้งต้นตามแกน Y)
        if (Math.abs(a.z - b.z) < 1e-6) rope.rotation.z = Math.PI / 2;
        else rope.rotation.x = Math.PI / 2;
        ring.add(rope);
      }
    }
    this.scene.add(ring);
  }

  private buildCrowd() {
    // ผู้ชมแบบเรียบง่าย (low-poly) รอบเวที — ประหยัดสำหรับมือถือ
    const mat = new MeshStandardMaterial({ color: 0x1c2233, roughness: 1 });
    const geo = new BoxGeometry(0.4, 0.8, 0.4);
    for (let i = 0; i < 60; i++) {
      const ang = (i / 60) * Math.PI * 2;
      const r = 6 + (i % 3) * 0.9;
      const m = new Mesh(geo, mat);
      m.position.set(Math.cos(ang) * r, 0.2 + (i % 3) * 0.5, FIGHT_DISTANCE / 2 + Math.sin(ang) * r);
      this.scene.add(m);
    }
  }

  resize(w: number, h: number) {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // จอแนวตั้ง: ถอยกล้องให้เห็นนักมวยทั้งสองคน
    this.camera.fov = w / h < 1 ? 70 : 55;
    this.camera.updateProjectionMatrix();
  }

  /** ปรับความละเอียดอัตโนมัติ: FPS ต่ำกว่า 55 นาน ๆ -> ลดความละเอียด, สูงต่อเนื่อง -> เพิ่มคืน */
  adapt(fps: number, renderMs: number) {
    const now = performance.now();
    if (now - this.adaptT < 1500 || fps <= 0) return;
    this.adaptT = now;
    let r = this.pixelRatio;
    // ลดความละเอียดเฉพาะเมื่อการวาดภาพเองเป็นตัวช้า (ไม่ใช่เพราะเบราว์เซอร์จำกัด 30 FPS เช่นโหมดประหยัดพลังงาน)
    if (fps < 52 && renderMs > 9 && r > 1) r = Math.max(1, r - 0.25);
    else if (fps > 58 && r < this.maxRatio) r = Math.min(this.maxRatio, r + 0.125);
    if (r !== this.pixelRatio) {
      this.pixelRatio = r;
      this.renderer.setPixelRatio(r);
      const s = this.renderer.getSize(new Vector2());
      this.renderer.setSize(s.x, s.y, false);
    }
  }

  cameraShake(amount: number) {
    this.shake = Math.max(this.shake, amount);
  }

  /** กล้อง Third-Person ด้านหลังไหล่ขวาของผู้เล่น ตามการเอียงตัวเล็กน้อย */
  updateCamera(dt: number, playerHead: Vector3) {
    const target = this.camBase.clone();
    target.x += playerHead.x * 0.35;
    target.y += (playerHead.y - 1.55) * 0.4;
    this.camera.position.lerp(target, 1 - Math.exp(-dt * 6));
    const look = this.lookAt.clone();
    if (this.shake > 0) {
      look.x += (Math.random() - 0.5) * this.shake * 0.05;
      look.y += (Math.random() - 0.5) * this.shake * 0.05;
      this.shake = Math.max(0, this.shake - dt * 4);
    }
    this.camera.lookAt(look);
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }
}
