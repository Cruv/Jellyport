import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Jellyport validates the browser Origin against Host, including the Vite port.
const backend = { target: 'http://127.0.0.1:8000', changeOrigin: false };

export default defineConfig({
  root: 'frontend',
  plugins: [react()],
  build: { outDir: '../dist/client', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': backend, '/health': backend },
  },
});
