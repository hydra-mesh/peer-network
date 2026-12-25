import {pathToFileURL} from 'node:url';
import {createWsRelayServer} from '@trystero-p2p/ws-relay/server';

export async function startRelay({host = '127.0.0.1', port = 0} = {}) {
  const relay = createWsRelayServer({host, port});
  await relay.ready;
  return {relay, url: `ws://${host}:${relay.address().port}`};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {relay, url} = await startRelay({
    host: process.env.RELAY_HOST ?? '127.0.0.1',
    port: Number(process.env.RELAY_PORT ?? 3002),
  });
  console.log(`Trystero signalling relay listening at ${url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void relay.close(); });
  }
}
