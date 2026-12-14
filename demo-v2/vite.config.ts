import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  build: mode === 'simulation' ? {
    outDir: 'dist/local',
    rollupOptions: { input: 'local.html' },
  } : {},
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
}));
