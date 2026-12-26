/**
 * Bundles server.ts (Express + Helix Bridge + LAN Transfer + WorkspaceStore)
 * into a single self-contained CommonJS file `dist-electron/server.cjs`
 * using esbuild so the packaged Windows Electron app has zero runtime tsx
 * or node_modules dependency issues inside app.asar.
 */
import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const outDir = path.resolve(process.cwd(), 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.resolve(process.cwd(), 'server.ts')],
  outfile: path.join(outDir, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: ['node20'],
  // vite is only dynamically imported in dev mode (!isProd); never needed in packaged Electron
  external: ['vite'],
  logLevel: 'info',
  sourcemap: false,
  minify: false,
  define: {
    'process.env.NANOFILE_BUNDLED': '"1"',
  },
});

console.log('[NanoFile] Bundled Electron backend -> dist-electron/server.cjs');
