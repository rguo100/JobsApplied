import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { defineConfig } from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    // The Hosting bundle must never enable the extension-only historical PoC.
    // This constant also lets Rollup remove the development-only code paths.
    define: {
      __APPLIEDYET_HISTORICAL_POC__: 'false',
    },
    // The Dashboard has no public static assets of its own. Do not copy the
    // extension manifest into the Hosting release.
    publicDir: false as const,
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'ensure-index-html',
        writeBundle() {
          const webHtmlPath = path.resolve(__dirname, 'dist-hosting/web.html');
          const indexHtmlPath = path.resolve(__dirname, 'dist-hosting/index.html');
          if (fs.existsSync(webHtmlPath) && !fs.existsSync(indexHtmlPath)) {
            fs.copyFileSync(webHtmlPath, indexHtmlPath);
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      outDir: 'dist-hosting',
      emptyOutDir: true,
      rollupOptions: {
        input: {
          main: path.resolve(__dirname, 'web.html'),
        },
      },
    },
  };
});
