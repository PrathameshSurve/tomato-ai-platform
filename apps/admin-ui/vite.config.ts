import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api/eval': 'http://localhost:3003',
      '/v1': 'http://localhost:3003',
      '/api': 'http://localhost:3012',
    },
  },
});
