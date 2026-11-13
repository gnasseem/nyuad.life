import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [
    react(),
    {
      // There is no index.html, so the dev server opens the app for every page path, as production does with the pass.
      name: 'app-fallback',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const path = (req.url ?? '/').split('?')[0]!;
          if (req.headers.accept?.includes('text/html') && !path.includes('.') && !path.startsWith('/@')) req.url = '/app.html';
          next();
        });
      },
    },
  ],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    sourcemap: false,
    // The app and the closed-for-works page. vercel.json serves the app only to visitors holding the pass cookie.
    rollupOptions: { input: { app: resolve(import.meta.dirname, 'web/app.html'), maintenance: resolve(import.meta.dirname, 'web/maintenance.html') } },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
});
