import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
export default defineConfig({ root: 'client', plugins: [react(), tailwind()], build: { outDir: '../dist', emptyOutDir: true }, server: { proxy: { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: true, configure: p => p.on('proxyReq', r => r.removeHeader('origin')) } } } });
