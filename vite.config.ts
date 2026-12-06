import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: 'client',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    include: ['occt-import-js'],
    exclude: ['@lofcz/openscad-wasm'],
  },
});
