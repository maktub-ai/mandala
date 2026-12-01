import { Agent, request, type IncomingMessage, type RequestOptions } from 'node:http';

const direct = new Agent({ keepAlive: true });
// The agent is explicit: neither the process-wide dispatcher nor a proxy-enabled
// global HTTP agent may handle local requests carrying launcher/workspace secrets.
export function requestLoopback(url: string, options: RequestOptions, onResponse: (res: IncomingMessage) => void) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/|$)/.test(url)) throw new TypeError('Expected a Mandala loopback URL');
  const target = new URL(url);
  return request(target, { method: options.method, headers: options.headers, signal: options.signal, agent: direct }, onResponse);
}

export function fetchLoopback(url: string, options: Pick<RequestOptions, 'method' | 'headers' | 'signal'> = {}) {
  return new Promise<{ status: number; ok: boolean; headers: Headers; json(): Promise<any> }>((resolve, reject) => {
    const fail = (cause: unknown) => reject(options.signal?.aborted ? options.signal.reason : new TypeError('Could not reach the local Mandala runtime', { cause }));
    const req = requestLoopback(url, options, res => {
      res.on('error', fail);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.destroy(); fail(new Error('Local redirects are not permitted')); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) { res.destroy(); fail(new Error('Local response too large')); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        resolve({ status, ok: status >= 200 && status < 300, headers, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      });
    });
    req.on('error', fail);
    req.end();
  });
}
