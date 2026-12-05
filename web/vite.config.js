import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
const t = (port) => ({ target: `http://localhost:${port}`, rewrite: (p) => p.replace(/^\/api\/[a-z]+/, '') });
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api/applications': t(3001), '/api/allocation': t(3002), '/api/scoring': t(3003), '/api/sim': t(3009) } },
});
