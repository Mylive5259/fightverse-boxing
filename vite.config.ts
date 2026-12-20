/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// HTTPS จำเป็นสำหรับกล้องบนมือถือเมื่อเปิดผ่าน IP ในวง LAN (Safari/Chrome บังคับ secure context)
export default defineConfig(({ command }) => ({
  plugins: command === 'serve' && process.env.NO_SSL !== '1' ? [basicSsl()] : [],
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
  build: { target: 'es2020', chunkSizeWarningLimit: 1500 },
  // MediaPipe ใช้ importScripts ใน worker -> ต้องเป็น classic worker
  worker: { format: 'iife' },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
}));
