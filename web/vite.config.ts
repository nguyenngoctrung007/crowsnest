import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// Run as `vite build web`: root is web/, output lands in dist/web (served by the local server).
// CSP forbids inline scripts, so the modulepreload polyfill (which Vite would inline) is off.
export default defineConfig({
  root: import.meta.dirname,
  base: '/',
  plugins: [preact()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
});
