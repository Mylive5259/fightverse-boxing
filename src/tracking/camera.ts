/**
 * เปิดกล้องหน้าผ่าน WebRTC getUserMedia — ตั้งค่าให้ทำงานได้บน Safari (iPhone) และ Chrome (Android)
 */
export interface CameraInfo {
  width: number;
  height: number;
  frameRate: number | null;
  label: string;
}

export async function startFrontCamera(video: HTMLVideoElement, targetHeight = 480): Promise<CameraInfo> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับกล้อง หรือหน้าเว็บไม่ได้เปิดผ่าน HTTPS');
  }
  // iOS Safari: ต้องมี playsinline + muted ไม่งั้นวิดีโอจะเด้งเต็มจอ/ไม่เล่น
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.muted = true;
  video.autoplay = true;

  const constraints: MediaStreamConstraints = {
    audio: false,
    video: {
      facingMode: 'user',
      // 640x480 พอสำหรับ Pose Lite และประหยัดเวลา inference บนมือถือ
      width: { ideal: Math.round((targetHeight * 4) / 3) },
      height: { ideal: targetHeight },
      frameRate: { ideal: 30, max: 30 },
    },
  };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    const name = (e as DOMException).name;
    if (name === 'NotAllowedError') throw new Error('ไม่ได้รับอนุญาตให้ใช้กล้อง — เปิดสิทธิ์กล้องในการตั้งค่าเบราว์เซอร์แล้วลองใหม่');
    if (name === 'NotFoundError') throw new Error('ไม่พบกล้องหน้าในอุปกรณ์นี้');
    if (name === 'OverconstrainedError') {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user' } });
    } else throw e;
  }
  video.srcObject = stream;
  await new Promise<void>((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadeddata = () => resolve();
  });
  await video.play();
  const track = stream.getVideoTracks()[0];
  const s = track.getSettings();
  return {
    width: video.videoWidth,
    height: video.videoHeight,
    frameRate: s.frameRate ?? null,
    label: track.label,
  };
}

export function stopCamera(video: HTMLVideoElement) {
  const s = video.srcObject as MediaStream | null;
  s?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
}
