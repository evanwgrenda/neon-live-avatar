import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Serves MediaPipe FaceLandmarker WASM runtime directly from node_modules during dev
 * and copies it into dist/mediapipe/wasm on build so no multi-MB binaries are committed to git.
 */
function mediaPipeWasmPlugin(): Plugin {
  const wasmSrcDir = path.resolve(
    __dirname,
    'node_modules/@mediapipe/tasks-vision/wasm',
  );

  return {
    name: 'mediapipe-wasm-serve',
    configureServer(server) {
      server.middlewares.use('/mediapipe/wasm', (req, res, next) => {
        const cleanName = path.basename((req.url || '').split('?')[0]);
        if (!cleanName) return next();
        const filePath = path.join(wasmSrcDir, cleanName);
        if (!fs.existsSync(filePath)) return next();

        if (cleanName.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        } else if (cleanName.endsWith('.js')) {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        }
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(filePath).pipe(res);
      });
    },
    writeBundle(options) {
      const outDir = options.dir ?? path.resolve(__dirname, 'dist');
      const targetDir = path.join(outDir, 'mediapipe/wasm');
      if (!fs.existsSync(wasmSrcDir)) return;
      fs.mkdirSync(targetDir, { recursive: true });
      for (const file of fs.readdirSync(wasmSrcDir)) {
        if (file.startsWith('vision_wasm_internal')) {
          fs.copyFileSync(path.join(wasmSrcDir, file), path.join(targetDir, file));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), mediaPipeWasmPlugin()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../shared'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: [path.resolve(__dirname, '..')],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3001',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 5173,
    strictPort: true,
  },
});
