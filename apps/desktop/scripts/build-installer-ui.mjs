// Builds the Smart Installer's wizard screens (installer-ui/) into dist/installer-ui/, where the
// desktop app loads them from in development (NxGen --smart-installer) and package.mjs copies them from.
import { build as vite } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(desktop, 'dist', 'installer-ui');
await vite({
  configFile: false,
  root: join(desktop, 'installer-ui'),
  base: './',
  logLevel: 'warn',
  plugins: [react(), tailwind()],
  build: { outDir: out, emptyOutDir: true, assetsDir: 'assets' },
});
console.log(`Built the Smart Installer screens → ${out}`);
