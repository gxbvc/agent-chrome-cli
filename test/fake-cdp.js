/**
 * A tiny fake Chrome DevTools endpoint for tests. No Chrome needed.
 *
 *   const fake = await startFakeChrome([{ url: 'https://one.test/' }, ...]);
 *   fake.port, fake.targets, fake.calls, await fake.stop()
 *
 * HTTP: /json/list, /json/version, /json/protocol (the protocol file that ships
 * with chrome-remote-interface). WebSocket: /devtools/page/<id> for each target.
 * Answers Target.createTarget / closeTarget, Page.navigate (then fires
 * Page.loadEventFired), Runtime.evaluate (location.href, document.title, 1),
 * Accessibility.getFullAXTree (a button named "page:<url>", so a snapshot shows
 * which tab it read), DOM.resolveNode and Runtime.callFunctionOn (a click).
 * Every call is recorded in `calls` as {method, targetId, params}.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import WebSocket from 'ws'; // ships with chrome-remote-interface (CommonJS, v7)

const WebSocketServer = WebSocket.Server;

const require = createRequire(import.meta.url);
const protocolJson = readFileSync(require.resolve('chrome-remote-interface/lib/protocol.json'), 'utf8');

export async function startFakeChrome(initial) {
  const targets = [];
  const calls = [];
  let nextId = 1;

  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });

  function addTarget(url, title) {
    // The ref cache keys files by the first 8 chars of the id, so vary those.
    const id = `T${String(nextId++).padStart(7, '0')}${'F'.repeat(24)}`;
    const t = { id, type: 'page', title: title || `Title ${id.slice(0, 8)}`, url };
    targets.push(t);
    return t;
  }
  for (const t of initial) addTarget(t.url, t.title);

  function listJson() {
    const port = server.address().port;
    return targets.map(t => ({
      ...t,
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
    }));
  }

  server.on('request', (req, res) => {
    const send = (body) => { res.setHeader('content-type', 'application/json'); res.end(body); };
    if (req.url === '/json/list' || req.url === '/json') return send(JSON.stringify(listJson()));
    if (req.url === '/json/version') return send(JSON.stringify({ Browser: 'FakeChrome/1.0' }));
    if (req.url === '/json/protocol') return send(protocolJson);
    res.statusCode = 404;
    res.end('not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const m = req.url.match(/^\/devtools\/page\/(.+)$/);
    const target = m && targets.find(t => t.id === m[1]);
    if (!target) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => handle(ws, target, JSON.parse(String(raw))));
    });
  });

  function handle(ws, target, msg) {
    const { id, method, params = {} } = msg;
    calls.push({ method, targetId: target.id, params });
    const reply = (result = {}) => ws.send(JSON.stringify({ id, result }));
    const event = (name, p = {}) => setTimeout(() => ws.send(JSON.stringify({ method: name, params: p })), 20);

    switch (method) {
      case 'Target.createTarget': {
        const t = addTarget(params.url || 'about:blank');
        return reply({ targetId: t.id });
      }
      case 'Target.closeTarget': {
        const i = targets.findIndex(t => t.id === params.targetId);
        if (i >= 0) targets.splice(i, 1);
        return reply({ success: i >= 0 });
      }
      case 'Page.navigate':
        target.url = params.url;
        event('Page.loadEventFired', { timestamp: 1 });
        return reply({ frameId: 'F1' });
      case 'Runtime.evaluate': {
        const e = params.expression;
        const value = e === 'location.href' ? target.url : e === 'document.title' ? target.title : e === '1' ? 1 : null;
        return reply({ result: { type: typeof value, value } });
      }
      case 'Page.getFrameTree':
        return reply({ frameTree: { frame: { id: 'F1', url: target.url } } });
      case 'Accessibility.getFullAXTree':
        return reply({
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: target.title }, childIds: ['2'], backendDOMNodeId: 1 },
            { nodeId: '2', role: { value: 'button' }, name: { value: `page:${target.url}` }, childIds: [], backendDOMNodeId: 42 },
          ],
        });
      case 'DOM.resolveNode':
        return reply({ object: { objectId: `obj-${params.backendNodeId}` } });
      case 'Runtime.callFunctionOn':
        return reply({ result: { type: 'undefined' } });
      default:
        return reply({}); // Page.enable, DOM.enable, Runtime.enable, Runtime.releaseObject, ...
    }
  }

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    port: server.address().port,
    targets,
    calls,
    /** calls to `method`, optionally only those on one target */
    callsTo(method, targetId) {
      return calls.filter(c => c.method === method && (!targetId || c.targetId === targetId));
    },
    async stop() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
