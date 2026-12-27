// Temporary Vite transform for a matched pair of experimental browser bundles.
// Keep the package and the consumer's wire format untouched.
export function layoutPlugin(layout) {
  const name = {file: 'hn-transfer', pcm: 'hn-audio'}[layout]
  if (!['pcm','file'].includes(layout)) throw Error('Expected LAYOUT=file or pcm')
  let matched = false
  return {
    name: 'alternate-channel',
    transform(code, id) {
      if (!id.endsWith('/dist/transport.js')) return
      matched = true
      function replace(search, replacement) {
        if (code.split(search).length !== 2) throw Error('Transport changed: '+search)
        code = code.replace(search, replacement)
      }
      replace('const channel = link.channel;', `const channel = packet.name === '${name}' ? link.extra : link.channel;`)
      replace('this.links.set(id, link);', `
        this.links.set(id, link);
        link.extra = connection.createDataChannel('experimental', {negotiated:true, id:44});
        link.extra.binaryType = 'arraybuffer';
        const second = reader((header,data,size) => {
          void this.receive(link,peer,header,data,size).catch(error=>this.report(error));
        });
        link.extra.onmessage = event => {
          if (!life.signal.aborted) {
            try { second(event.data) } catch { this.report(invalid()); drop() }
          }
        };
        link.extra.onclose = link.extra.onerror = drop;
      `)
      replace('channel.onopen = open;', `
        const both = () => {
          if (channel.readyState === 'open' && link.extra.readyState === 'open') open();
        };
        channel.onopen = link.extra.onopen = both;
      `)
      replace("if (channel.readyState === 'open')", "if (channel.readyState === 'open' && link.extra.readyState === 'open')")
      replace('link.channel.onopen =', 'link.extra.onmessage = link.extra.onopen = link.extra.onclose = link.extra.onerror = null; link.extra.close(); link.channel.onopen =')
      return code
    },
    buildEnd(error) {
      if (!error && !matched) throw Error('Experimental transport was not bundled')
    }
  }
}
