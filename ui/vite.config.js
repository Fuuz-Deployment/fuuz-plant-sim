import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/* One set of paths (/api/*) in dev and in Docker: Vite proxies here, nginx proxies there
   (docker/nginx.conf). The page and the data share an origin either way, so there is no CORS.
   `npm run dev:mock` points SIM_URL at the mock (mock/dev.mjs). */
const target = (env, fallback) => process.env[env] || fallback;
const strip = prefix => p => p.replace(new RegExp('^' + prefix), '');

export default defineConfig({
  plugins: [react()],
  server: {
    host: process.env.VITE_HOST || '0.0.0.0',
    port: Number(process.env.VITE_PORT || 5174),
    proxy: {
      '/api/sim':       { target: target('SIM_URL', 'http://localhost:4851'), changeOrigin: true, rewrite: strip('/api/sim') },
      '/api/collector': { target: target('COLLECTOR_URL', 'http://localhost:4852'), changeOrigin: true, rewrite: strip('/api/collector') },
      '/api/harness':   { target: target('HARNESS_URL', 'http://localhost:4853'), changeOrigin: true, rewrite: strip('/api/harness') },
      '/api/netctl':    { target: target('NETCTL_URL', 'http://localhost:4860'), changeOrigin: true, rewrite: strip('/api/netctl') },
      '/api/qdb/exec':  { target: target('QDB_URL', 'http://localhost:9000'), changeOrigin: true, rewrite: strip('/api/qdb') }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    /* echarts is the one big dependency; keep it in its own chunk so app changes do not re-ship it */
    rollupOptions: { output: { manualChunks: { echarts: ['echarts/core', 'echarts/charts', 'echarts/components', 'echarts/renderers'] } } },
    chunkSizeWarningLimit: 900
  }
});
