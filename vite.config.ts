import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(root, 'web'),
  plugins: [react()],
  build: { outDir: path.resolve(root, 'dist'), emptyOutDir: true },
});
