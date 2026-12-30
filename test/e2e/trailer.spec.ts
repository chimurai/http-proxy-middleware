import { once } from 'node:events';
import { createServer } from 'node:http';
import { type AddressInfo, type Server, connect, createServer as createNetServer } from 'node:net';

import type { Options } from '../../src/types';
import { createProxyMiddleware } from './test-kit';

const servers: Server[] = [];

async function listen(server: Server): Promise<number> {
  servers.push(server.listen(0, '127.0.0.1'));
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function startProxy(targetPort: number, options: Options = {}): Promise<number> {
  const middleware = createProxyMiddleware({
    target: `http://127.0.0.1:${targetPort}`,
    ...options,
  });
  const server = createServer((req, res) => middleware(req, res, () => res.end()));
  server.on('upgrade', middleware.upgrade);
  return listen(server);
}

/** Records the request Trailer header of everything reaching the target. */
async function startTarget() {
  const trailers: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    trailers.push(req.headers.trailer);
    req.resume();
    req.on('end', () => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/redirected' });
      }
      res.end();
    });
  });
  server.on('upgrade', (req, socket) => {
    trailers.push(req.headers.trailer);
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
  });
  return { port: await listen(server), trailers };
}

/** Node refuses to send these invalid responses, so the target is a raw TCP server. */
function startRawTarget(response: string): Promise<number> {
  return listen(createNetServer((socket) => socket.once('data', () => socket.end(response))));
}

function send(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload));
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (response += chunk));
    socket.once('end', () => resolve(response));
    socket.once('error', reject);
  });
}

const get = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: x\r\nTrailer: x-a\r\nConnection: close\r\n\r\n`;

const chunkedPost = (path: string, extraHeaders = '') =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nTrailer: x-a\r\nTransfer-Encoding: chunked\r\n${extraHeaders}Connection: close\r\n\r\n2\r\nhi\r\n0\r\nx-a: 1\r\n\r\n`;

// http-proxy types followRedirects as boolean
const maxRedirects = 3 as unknown as boolean;
// http-proxy resolves relative redirects against the Host header, so it must point to the target
const changeOrigin = true;

describe('E2E Trailer headers (ERR_HTTP_TRAILER_INVALID)', () => {
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  describe('request', () => {
    it.each<[string, string, Options]>([
      ['non-chunked request', get('/'), {}],
      ['chunked request', chunkedPost('/'), {}],
      ['redirect', chunkedPost('/redirect'), { changeOrigin, followRedirects: true }],
      [
        'redirect with Expect from the client',
        chunkedPost('/redirect', 'Expect: 100-continue\r\n'),
        { changeOrigin, followRedirects: true },
      ],
      [
        'redirect with Expect from options.headers',
        chunkedPost('/redirect'),
        { changeOrigin, followRedirects: true, headers: { expect: '100-continue' } },
      ],
      [
        'numeric followRedirects with Expect from the client',
        chunkedPost('/redirect', 'Expect: 100-continue\r\n'),
        { changeOrigin, followRedirects: maxRedirects },
      ],
      [
        'numeric followRedirects with Expect from options.headers',
        chunkedPost('/redirect'),
        { changeOrigin, followRedirects: maxRedirects, headers: { expect: '100-continue' } },
      ],
      [
        'redirect with a proxyReq handler that flushes headers',
        chunkedPost('/redirect'),
        {
          changeOrigin,
          followRedirects: true,
          on: { proxyReq: (proxyReq) => proxyReq.flushHeaders() },
        },
      ],
      ['Trailer from options.headers', get('/'), { headers: { Trailer: 'x-a' } }],
    ])('should not forward Trailer: %s', async (_, payload, options) => {
      const target = await startTarget();
      const port = await startProxy(target.port, options);

      const response = await send(port, payload);

      expect(response).toContain('HTTP/1.1 200 OK');
      expect(target.trailers.length).toBeGreaterThan(0);
      expect(target.trailers.filter(Boolean)).toEqual([]);
    });

    it('should not forward Trailer on WebSocket upgrades', async () => {
      const target = await startTarget();
      const port = await startProxy(target.port, { headers: { Trailer: 'x-a' } });

      const response = await send(
        port,
        'GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nTrailer: x-a\r\n\r\n',
      );

      expect(response).toContain('101 Switching Protocols');
      expect(target.trailers).toEqual([undefined]);
    });

    it('should not mutate options.headers', async () => {
      const headers = { Trailer: 'x-a' };
      const target = await startTarget();
      const port = await startProxy(target.port, { headers });

      await send(port, get('/'));

      expect(headers).toEqual({ Trailer: 'x-a' });
    });

    it('should keep incoming chunked Trailer visible to proxyReq hooks', async () => {
      let trailerInHook: string | undefined;
      const target = await startTarget();
      const port = await startProxy(target.port, {
        on: {
          proxyReq: (_proxyReq, req) => {
            trailerInHook = req.headers.trailer as string | undefined;
          },
        },
      });

      const response = await send(port, chunkedPost('/'));

      expect(response).toContain('HTTP/1.1 200 OK');
      expect(trailerInHook).toBe('x-a');
      expect(target.trailers.filter(Boolean)).toEqual([]);
    });
  });

  describe('response', () => {
    const chunked =
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-A\r\n\r\n2\r\nOK\r\n0\r\nX-A: 1\r\n\r\n';
    const bodyless = (status: string) =>
      `HTTP/1.1 ${status}\r\nTrailer: X-A\r\nConnection: close\r\n\r\n`;
    const request = (method: string, version = '1.1') =>
      `${method} / HTTP/${version}\r\nHost: x\r\nConnection: close\r\n\r\n`;

    it.each([
      ['chunked response', request('GET'), chunked, '200 OK'],
      ['HTTP/1.0 client', request('GET', '1.0'), chunked, '200 OK'],
      [
        'Content-Length response',
        request('GET'),
        'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTrailer: X-A\r\nConnection: close\r\n\r\nOK',
        '200 OK',
      ],
      ['HEAD request', request('HEAD'), bodyless('200 OK'), '200 OK'],
      ['204 response', request('GET'), bodyless('204 No Content'), '204 No Content'],
      ['304 response', request('GET'), bodyless('304 Not Modified'), '304 Not Modified'],
    ])('should remove Trailer: %s', async (_, payload, targetResponse, status) => {
      const port = await startProxy(await startRawTarget(targetResponse));

      const response = await send(port, payload);

      expect(response).toContain(status);
      expect(response).not.toMatch(/^trailer:/im);
    });

    it('should keep Trailer for selfHandleResponse handlers', async () => {
      let trailer: string | undefined;
      const port = await startProxy(await startRawTarget(chunked), {
        selfHandleResponse: true,
        on: {
          proxyRes: (proxyRes, req, res) => {
            trailer = proxyRes.headers.trailer;
            proxyRes.resume();
            res.end();
          },
        },
      });

      await send(port, request('GET'));

      expect(trailer).toBe('X-A');
    });
  });
});
