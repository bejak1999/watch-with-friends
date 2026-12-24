import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_TARGET = process.env.VITE_API_TARGET || 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  // The commit this page was built from, so it can tell when the server has
  // moved on to a newer build and offer a reload.
  define: {
    __APP_COMMIT__: JSON.stringify(process.env.APP_COMMIT || 'dev'),
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/userscript': { target: API_TARGET },
      '/sync-window': { target: API_TARGET },
      '/socket.io': { target: API_TARGET, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
});
