import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  build: {
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      name: 'MiaWidget',
      formats: ['iife'],
      fileName: () => 'mia-widget.js',
    },
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    target: 'es2022',
  },
});
