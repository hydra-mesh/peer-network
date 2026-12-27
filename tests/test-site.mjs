import {createServer} from 'node:http';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

// Use a static bundle. Even with HMR disabled, the Vite dev client opens
// a WebSocket that would mask the dependency these tests guard against.
async function bundle(plugins = []) {
  const result = await build({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false, plugins,
    logLevel: 'error',
    build: {write: false, rolldownOptions: {input: 'tests/browser.html'}},
  });
  return new Map(result.output.map(file =>
    ['/' + file.fileName, file.type === 'asset' ? file.source : file.code]));
}

let assets;
export async function startTestSite(plugins) {
  const files = await (plugins ? bundle(plugins) : (assets ??= bundle()));
  const site = createServer((request, response) => {
    const file = files.get(request.url);
    if (!file) return response.writeHead(404).end();
    const type = request.url.endsWith('.html') ? 'text/html' : 'text/javascript';
    response.writeHead(200, {'Content-Type': type}).end(file);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  return {site, url: `http://127.0.0.1:${site.address().port}/tests/browser.html`};
}
