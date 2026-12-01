import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { fetchLoopback } from '../desktop/loopback-http';
import { handleServiceControl, type ServiceRecord } from '../desktop/service-discovery';

test('desktop proves runtime identity without sending the authenticated probe through a broken proxy', async () => {
  let proxyCalls = 0;
  const proxy = createServer((_req, res) => { proxyCalls++; res.writeHead(502).end(); });
  proxy.on('connect', (_req, socket) => { proxyCalls++; socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
  const record: ServiceRecord = { pid: process.pid, origin: '', secret: 'a'.repeat(64), setupToken: 'b'.repeat(43) };
  const daemon = createServer((req, res) => {
    if (req.url === '/auth/desktop/bootstrap') { res.writeHead(200).end('{"partition":"signin"}'); return; }
    if (req.url === '/redirect') { res.writeHead(302, { Location: record.origin + '/auth/desktop/bootstrap' }).end(); return; }
    if (!handleServiceControl(record, req, res, () => {}, { build: { version: '0.0.2-dev', commit: 'c'.repeat(40) } })) res.writeHead(404).end();
  });
  const listen = async (server: typeof daemon) => {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    return (server.address() as { port: number }).port;
  };
  try {
    const proxyPort = await listen(proxy);
    record.origin = 'http://127.0.0.1:' + await listen(daemon);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:https?_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(key)));
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { controlService } from './desktop/service-discovery.ts';
      const record = JSON.parse(process.argv[1]);
      const reply = await controlService(record, 'probe');
      const { fetchLoopback } = await import('./desktop/loopback-http.ts');
      const local = await fetchLoopback(record.origin + '/auth/desktop/bootstrap');
      // A normal fetch should still use the inherited proxy.
      let ordinaryFetchFailed = false;
      try { await fetch(record.origin + '/auth/desktop/bootstrap', { signal: AbortSignal.timeout(1000) }); }
      catch { ordinaryFetchFailed = true; }
      process.stdout.write(JSON.stringify({ reply, local: await local.json(), ordinaryFetchFailed }));
    `, JSON.stringify(record)], { env: { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:' + proxyPort }, timeout: 4000 });
    expect(JSON.parse(stdout)).toEqual({
      reply: { build: { version: '0.0.2-dev', commit: 'c'.repeat(40) }, canStopIfIdle: false },
      local: { partition: 'signin' }, ordinaryFetchFailed: true,
    });
    expect(proxyCalls).toBe(1);
    await expect(fetchLoopback(record.origin + '/redirect')).rejects.toThrow('Could not reach the local Mandala runtime');
    await expect(fetchLoopback('http://127.0.0.1.example.invalid:80/test')).rejects.toThrow('Expected a Mandala loopback URL');
  } finally {
    proxy.closeAllConnections();
    daemon.closeAllConnections();
    proxy.close();
    daemon.close();
  }
});
