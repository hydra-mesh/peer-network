import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import manifest from '../package.json' with { type: 'json' };

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [{
    name: 'runtime-dependency-notices',
    generateBundle() {
      const fileName = 'THIRD-PARTY-NOTICES.md';
      const source = readFileSync(new URL('../' + fileName, import.meta.url), 'utf8');
      this.emitFile({ type: 'asset', fileName, source });
    },
  }],
  define: {
    __DEMO_BUILD__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 12) ?? 'local'),
    __DEMO_VERSION__: JSON.stringify(manifest.version),
  },
});
