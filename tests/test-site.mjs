import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';

export async function startTestSite() {
  const site = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    optimizeDeps: {entries: ['tests/browser.html']},
    server: {host: '127.0.0.1', port: 0, hmr: false, watch: null},
  });
  await site.listen();
  const address = site.httpServer.address();
  return {site, url: `http://127.0.0.1:${address.port}/tests/browser.html`};
}
