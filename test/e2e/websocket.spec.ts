import * as http from 'node:http';
import { Socket } from 'node:net';

import getPort from 'get-port';
import type { Mockttp } from 'mockttp';
import { getLocal } from 'mockttp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawData } from 'ws';
import { WebSocket } from 'ws';

import type { RequestHandler } from '../../src/types.js';
import { createMockRequest, createMockResponse } from '../test-utils.js';
import { createApp, createAppWithPath, createProxyMiddleware } from './test-kit.js';

/********************************************************************
 * - Not possible to use `supertest` to test WebSockets
 * - Make sure to use different port for each test to avoid flakiness
 ********************************************************************/

describe('E2E WebSocket proxy', () => {
  let proxyServer: http.Server;
  let ws: WebSocket;
  let mockWsTargetServer: Mockttp;
  let proxyMiddleware: RequestHandler;
  let SERVER_PORT: number;

  beforeEach(async () => {
    mockWsTargetServer = getLocal();
    await mockWsTargetServer.start();
    await mockWsTargetServer.forAnyWebSocket().thenEcho();

    SERVER_PORT = await getPort();
  });

  beforeEach(() => {
    proxyMiddleware = createProxyMiddleware({
      target: mockWsTargetServer.url,
      ws: true,
      pathRewrite: { '^/socket': '' },
    });
  });

  const toWebSocketUrl = (url: string) => url.replace(/^http/, 'ws');

  const closeServer = (server?: http.Server) => {
    if (!server?.listening) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  };

  const closeWebSocketClient = (socket?: WebSocket) => {
    if (!socket || socket.readyState === WebSocket.CLOSED) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.once('error', () => resolve());

      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
        return;
      }

      socket.close();
    });
  };

  const connectWebSocket = (url: string) => {
    return new Promise<void>((resolve, reject) => {
      ws = new WebSocket(url);
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
  };

  const receiveMessage = () => {
    return new Promise<string | RawData>((resolve) => {
      ws.once('message', (data, isBinary) => {
        const message = isBinary ? data : data.toString();
        resolve(message);
      });
    });
  };

  afterEach(async () => {
    await Promise.all([
      closeServer(proxyServer),
      closeWebSocketClient(ws),
      mockWsTargetServer.stop(),
    ]);
  });

  describe('option.ws', () => {
    beforeEach(async () => {
      proxyServer = createApp(proxyMiddleware).listen(SERVER_PORT);

      // quick & dirty Promise version of http.get (don't care about correctness)
      const get = async (uri: string) => new Promise((resolve, reject) => http.get(uri, resolve));

      // need to make a normal http request, so http-proxy-middleware can catch the upgrade request
      await get(`http://localhost:${SERVER_PORT}/`);
      // do a second http request to make sure only 1 listener subscribes to upgrade request
      await get(`http://localhost:${SERVER_PORT}/`);

      await connectWebSocket(`ws://localhost:${SERVER_PORT}/socket`);
    });

    it('should proxy to path', async () => {
      const messageReceived = receiveMessage();
      ws.send('foobar');

      await expect(messageReceived).resolves.toBe('foobar');
    });

    it('should forward websocket upgrade to /ws-path without duplicating the mounted path', async () => {
      const sockJsPort = await getPort();

      const sockJsTargetServer = getLocal();
      await sockJsTargetServer.start();
      // performs an initial regular HTTP GET request subscribe to server upgrade event internally.
      await sockJsTargetServer.forGet('/ws-path').thenReply(200, 'ok');
      const sockJsRule = await sockJsTargetServer.forAnyWebSocket().thenEcho();

      const sockJsMiddleware = createProxyMiddleware({
        target: `${sockJsTargetServer.url}`,
        ws: true,
      });

      const sockJsServer = createAppWithPath('/ws-path', sockJsMiddleware).listen(sockJsPort);

      await new Promise((resolve, reject) => {
        http.get(`http://localhost:${sockJsPort}/ws-path`, resolve).on('error', reject);
      });

      const sockJsClient = new WebSocket(`ws://localhost:${sockJsPort}/ws-path`);

      try {
        await new Promise<void>((resolve, reject) => {
          sockJsClient.once('open', () => resolve());
          sockJsClient.once('error', reject);
        });

        const seenRequests = await sockJsRule.getSeenRequests();
        expect(seenRequests).toHaveLength(1);
        const upstreamPathname = new URL(seenRequests[0].url).pathname;
        expect(upstreamPathname).toBe('/ws-path');
      } finally {
        await Promise.all([
          closeWebSocketClient(sockJsClient),
          closeServer(sockJsServer),
          sockJsTargetServer.stop(),
        ]);
      }
    });

    it('should proxy websocket upgrades for two mounted paths with separate targets', async () => {
      const serverPort = await getPort();

      const targetServerA = getLocal();
      const targetServerB = getLocal();
      await targetServerA.start();
      await targetServerB.start();
      await targetServerA.forGet('/ws-path-a').thenReply(200, 'ok');
      await targetServerB.forGet('/ws-path-b').thenReply(200, 'ok');
      await targetServerA.forAnyWebSocket().thenEcho();
      await targetServerB.forAnyWebSocket().thenEcho();

      const middlewareA = createProxyMiddleware({
        target: targetServerA.url,
        ws: true,
        // NOTE: when multiple ws middlewares share one server, scope each with pathFilter
        // so only the intended middleware handles a given upgrade request.
        pathFilter: '/ws-path-a',
      });

      const middlewareB = createProxyMiddleware({
        target: targetServerB.url,
        ws: true,
        pathFilter: '/ws-path-b',
      });

      const multiMountServer = createAppWithPath('/ws-path-a', middlewareA)
        .use('/ws-path-b', middlewareB)
        .listen(serverPort);

      const connectAndEcho = async (path: string, message: string) => {
        const socket = new WebSocket(`ws://localhost:${serverPort}${path}`);

        try {
          await new Promise<void>((resolve, reject) => {
            socket.once('open', () => resolve());
            socket.once('error', reject);
          });

          const echoed = new Promise<string>((resolve) => {
            socket.once('message', (data) => resolve(data.toString()));
          });

          socket.send(message);
          await expect(echoed).resolves.toBe(message);
        } finally {
          await closeWebSocketClient(socket);
        }
      };

      try {
        // NOTE: perform a normal HTTP request per mounted path first so each middleware
        // subscribes to the server upgrade event before the websocket connection starts.
        await new Promise((resolve, reject) => {
          http.get(`http://localhost:${serverPort}/ws-path-a`, resolve).on('error', reject);
        });

        await new Promise((resolve, reject) => {
          http.get(`http://localhost:${serverPort}/ws-path-b`, resolve).on('error', reject);
        });

        await connectAndEcho('/ws-path-a', 'from-a');
        await connectAndEcho('/ws-path-b', 'from-b');
      } finally {
        await Promise.all([
          closeServer(multiMountServer),
          targetServerA.stop(),
          targetServerB.stop(),
        ]);
      }
    });
  });

  describe('option.ws with external server "upgrade"', () => {
    beforeEach(async () => {
      proxyServer = createApp(proxyMiddleware).listen(SERVER_PORT);
      proxyServer.on('upgrade', proxyMiddleware.upgrade);

      await connectWebSocket(`ws://localhost:${SERVER_PORT}/socket`);
    });

    it('should proxy to path', async () => {
      const messageReceived = receiveMessage();
      ws.send('foobar');

      await expect(messageReceived).resolves.toBe('foobar');
    });
  });

  describe('unmatched WebSocket upgrade', () => {
    it('should handle socket errors without destroying the socket', () => {
      const logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        pathFilter: '/ws',
        ws: true,
        logger,
      });
      const server = http.createServer();
      // The upgrade hook discovers the server from the incoming request's socket.
      const req = createMockRequest({
        url: '/',
        socket: { server } as unknown as Socket,
      });
      const socket = new Socket();
      const socketError = new Error('connection reset');

      // This unmatched upgrade must remain safe for another middleware to handle.
      middleware.upgrade(req, socket, Buffer.alloc(0));

      // Simulate the socket error caused by a client TCP reset.
      expect(() => socket.emit('error', socketError)).not.toThrow();
      expect(logger.error).toHaveBeenCalledWith(socketError);
      expect(socket.destroyed).toBe(false);
      // This unconnected test socket is destroyed only for cleanup.
      socket.destroy();
    });
  });

  describe('matched WebSocket upgrade', () => {
    it('should retain the socket error guard until proxy.ws installs its listener', async () => {
      const logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      let resolveRouter: (target: string) => void = () => {};
      // Keep preparation pending so the temporary socket guard handles early errors.
      const routerReady = new Promise<string>((resolve) => {
        resolveRouter = resolve;
      });
      // Capture the synchronous handoff point after httpxy installs its socket listener.
      const proxyReqWs = vi.fn((_proxyReq, _req, proxySocket) => {
        expect(proxySocket.destroyed).toBe(false);
      });
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        pathFilter: '/ws',
        ws: true,
        logger,
        router: () => routerReady,
        on: {
          proxyReqWs,
        },
      });
      const server = http.createServer();
      // The upgrade method and header let httpxy accept this as a WebSocket request.
      const req = createMockRequest({
        url: '/ws',
        method: 'GET',
        headers: { upgrade: 'websocket' },
        socket: { server } as unknown as Socket,
      });
      const socket = new Socket();
      const socketError = new Error('connection reset');

      // A matched upgrade must install the guard before asynchronous preparation starts.
      middleware.upgrade(req, socket, Buffer.alloc(0));
      await Promise.resolve();

      const temporaryErrorListener = socket.listeners('error')[0];
      // Preparation is still pending, so only the temporary guard should be attached.
      expect(temporaryErrorListener).toBeDefined();
      expect(socket.listenerCount('error')).toBe(1);

      // The guard must absorb early socket errors without destroying the connection.
      expect(() => socket.emit('error', socketError)).not.toThrow();
      expect(logger.error).toHaveBeenCalledWith(socketError);
      expect(socket.listeners('error')).toContain(temporaryErrorListener);

      // proxy.ws installs its own listener synchronously; only then may the temporary guard go.
      resolveRouter(mockWsTargetServer.url);
      await routerReady;
      await new Promise<void>((resolve) => setImmediate(resolve));

      // A valid handoff fires proxyReqWs while the socket is still usable.
      expect(proxyReqWs).toHaveBeenCalledTimes(1);
      expect(socket.destroyed).toBe(false);
      // The temporary guard is released, leaving the listener installed by httpxy.
      expect(socket.listeners('error')).not.toContain(temporaryErrorListener);
      const proxyErrorListener = socket
        .listeners('error')
        .find((listener) => listener !== temporaryErrorListener);
      expect(proxyErrorListener).toBeDefined();
      expect(socket.listeners('error')).toContain(proxyErrorListener);

      socket.destroy();
    });

    it('should prevent later upgrade listeners from racing on a matched socket', async () => {
      let resolveRouter: (target: string) => void = () => {};
      const routerReady = new Promise<string>((resolve) => {
        resolveRouter = resolve;
      });
      const unmatchedProxyReqWs = vi.fn();
      const matchedProxyReqWs = vi.fn();
      const catchAllProxyReqWs = vi.fn();

      const proxyA = createProxyMiddleware({
        target: mockWsTargetServer.url,
        pathFilter: '/a',
        ws: true,
        on: { proxyReqWs: unmatchedProxyReqWs },
      });
      const proxyB = createProxyMiddleware({
        target: mockWsTargetServer.url,
        pathFilter: '/b',
        pathRewrite: { '^/b': '' },
        ws: true,
        router: () => routerReady,
        on: { proxyReqWs: matchedProxyReqWs },
      });
      const proxyRoot = createProxyMiddleware({
        target: mockWsTargetServer.url,
        pathFilter: '/',
        ws: true,
        on: { proxyReqWs: catchAllProxyReqWs },
      });

      const server = http.createServer();
      const req = createMockRequest({
        url: '/b/chat',
        method: 'GET',
        headers: { upgrade: 'websocket' },
        socket: { server } as unknown as Socket,
      });
      const socket = new Socket();

      server.on('upgrade', proxyA.upgrade);
      server.on('upgrade', proxyB.upgrade);
      server.on('upgrade', proxyRoot.upgrade);

      server.emit('upgrade', req, socket, Buffer.alloc(0));

      resolveRouter(mockWsTargetServer.url);
      await routerReady;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(unmatchedProxyReqWs).not.toHaveBeenCalled();
      expect(matchedProxyReqWs).toHaveBeenCalledTimes(1);
      expect(catchAllProxyReqWs).not.toHaveBeenCalled();
      expect(req.url).toBe('/chat');

      socket.destroy();
    });

    it('should only proxy once across multiple E2E ws middlewares when paths overlap', async () => {
      const targetB = getLocal();
      const fallbackTarget = getLocal();
      await Promise.all([targetB.start(), fallbackTarget.start()]);
      const wsEndpointB = await targetB.forAnyWebSocket().thenEcho();
      const fallbackEndpoint = await fallbackTarget.forAnyWebSocket().thenEcho();

      const proxyB = createProxyMiddleware({
        target: targetB.url,
        pathFilter: '/b',
        pathRewrite: { '^/b': '' },
        ws: true,
        router: async () => targetB.url,
      });
      const proxyRoot = createProxyMiddleware({
        target: fallbackTarget.url,
        pathFilter: '/',
        ws: true,
      });

      proxyServer = createApp(proxyB, proxyRoot).listen(SERVER_PORT);

      try {
        // Trigger regular HTTP requests so both middlewares attach server upgrade handlers.
        await new Promise((resolve) => http.get(`http://localhost:${SERVER_PORT}/b/ping`, resolve));
        await new Promise((resolve) => http.get(`http://localhost:${SERVER_PORT}/`, resolve));

        await connectWebSocket(`ws://localhost:${SERVER_PORT}/b/socket`);
        const messageReceived = receiveMessage();
        ws.send('only-proxy-b');
        await expect(messageReceived).resolves.toBe('only-proxy-b');

        const seenB = await wsEndpointB.getSeenRequests();
        expect(seenB).toHaveLength(1);
        expect(new URL(seenB[0].url).pathname).toBe('/socket');
        expect(await fallbackEndpoint.getSeenRequests()).toHaveLength(0);
      } finally {
        await Promise.all([targetB.stop(), fallbackTarget.stop()]);
      }
    });
  });

  describe('option.ws across multiple servers', () => {
    it('should proxy websocket upgrades on every attached server', async () => {
      const serverPortA = await getPort();
      const serverPortB = await getPort();

      const proxyServerA = createApp(proxyMiddleware).listen(serverPortA);
      const proxyServerB = createApp(proxyMiddleware).listen(serverPortB);

      const connectWebSocketWithTimeout = (url: string) => {
        return new Promise<void>((resolve, reject) => {
          const socket = new WebSocket(url);
          const timeout = setTimeout(() => {
            socket.terminate();
            reject(new Error(`Timed out connecting to ${url}`));
          }, 2000);

          socket.once('open', () => {
            clearTimeout(timeout);
            socket.close();
            resolve();
          });

          socket.once('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
      };

      try {
        await new Promise((resolve, reject) => {
          http.get(`http://localhost:${serverPortA}/`, resolve).on('error', reject);
        });

        await new Promise((resolve, reject) => {
          http.get(`http://localhost:${serverPortB}/`, resolve).on('error', reject);
        });

        await expect(
          connectWebSocketWithTimeout(`ws://localhost:${serverPortA}/socket`),
        ).resolves.toBeUndefined();
        await expect(
          connectWebSocketWithTimeout(`ws://localhost:${serverPortB}/socket`),
        ).resolves.toBeUndefined();
      } finally {
        await Promise.all([closeServer(proxyServerA), closeServer(proxyServerB)]);
      }
    });
  });

  describe('with router and pathRewrite', () => {
    beforeEach(() => {
      const proxyMiddleware = createProxyMiddleware({
        // cSpell:ignore notworkinghost
        target: 'ws://notworkinghost:6789',
        router: { '/socket': toWebSocketUrl(mockWsTargetServer.url) },
        pathRewrite: { '^/socket': '' },
      });

      proxyServer = createApp(proxyMiddleware).listen(SERVER_PORT);

      proxyServer.on('upgrade', proxyMiddleware.upgrade);
    });

    beforeEach(async () => {
      await connectWebSocket(`ws://localhost:${SERVER_PORT}/socket`);
    });

    it('should proxy to path', async () => {
      const messageReceived = receiveMessage();
      ws.send('foobar');

      await expect(messageReceived).resolves.toBe('foobar');
    });
  });

  describe('with error in router', () => {
    beforeEach(() => {
      const proxyMiddleware = createProxyMiddleware({
        // cSpell:ignore notworkinghost
        target: `http://notworkinghost:6789`,
        router: async () => {
          throw new Error('error');
        },
      });

      proxyServer = createApp(proxyMiddleware).listen(SERVER_PORT);

      proxyServer.on('upgrade', proxyMiddleware.upgrade);
    });

    it('should handle error', async () => {
      await new Promise<void>((resolve) => {
        ws = new WebSocket(`ws://localhost:${SERVER_PORT}/socket`);

        ws.once('error', (err) => {
          expect(err).toBeTruthy();
          resolve();
        });
      });
    });
  });

  describe('with unreachable websocket target', () => {
    it('should call on.error when proxy.ws rejects', async () => {
      // getPort returns a free port number; because nothing is started there,
      // connecting to this ws target fails and proxy.ws rejects.
      const unreachablePort = await getPort();
      const onError = vi.fn((err, req, socket) => {
        // Ensure hanging sockets are cleaned up in case the client does not close itself.
        (socket as Socket).destroy();
      });

      const middleware = createProxyMiddleware({
        target: `ws://127.0.0.1:${unreachablePort}`,
        ws: true,
        on: {
          error: onError,
        },
      });

      proxyServer = createApp(middleware).listen(SERVER_PORT);
      proxyServer.on('upgrade', middleware.upgrade);

      await new Promise<void>((resolve) => {
        ws = new WebSocket(`ws://localhost:${SERVER_PORT}/socket`);
        ws.once('error', () => resolve());
        ws.once('open', () => {
          ws.close();
          resolve();
        });
      });

      expect(onError).toHaveBeenCalledTimes(1);
      const [err, req, socket] = onError.mock.calls[0];
      expect(err).toBeTruthy();
      expect(req.url).toBe('/socket');
      expect(socket).toBeTruthy();
    });
  });

  describe('ws enabled without server object (issue #143)', () => {
    it('should not crash when server is undefined', async () => {
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        ws: true,
        pathFilter: '/api',
      });

      // Mock request without server attached
      const mockReq = createMockRequest({
        url: '/other', // Non-matching path
        headers: {},
        socket: {} as unknown as Socket, // socket without server property
      });

      const mockRes = createMockResponse();

      const mockNext = vi.fn();

      // Should not throw TypeError
      await expect(middleware(mockReq, mockRes, mockNext)).resolves.toBeUndefined();

      expect(mockNext).toHaveBeenCalled();
    });

    it('should still work when server is available', async () => {
      proxyServer = createApp(proxyMiddleware).listen(SERVER_PORT);

      // Make HTTP request first
      await new Promise((resolve) => http.get(`http://localhost:${SERVER_PORT}/`, resolve));

      // WebSocket should work normally
      await new Promise<void>((resolve, reject) => {
        ws = new WebSocket(`ws://localhost:${SERVER_PORT}/socket`);
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });

      const messageReceived = new Promise<string>((resolve) => {
        ws.on('message', (data) => resolve(data.toString()));
      });

      ws.send('test-message');
      const response = await messageReceived;
      expect(response).toBe('test-message');
    });

    it('should not crash when server is null', async () => {
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        ws: true,
        pathFilter: '/api',
      });

      // Mock request with null server
      const mockReq = createMockRequest({
        url: '/other',
        headers: {},
        socket: { server: null } as unknown as Socket, // explicitly null
      });

      const mockRes = createMockResponse();

      const mockNext = vi.fn();

      await expect(middleware(mockReq, mockRes, mockNext)).resolves.toBeUndefined();

      expect(mockNext).toHaveBeenCalled();
    });

    it('should not crash on matching path with undefined server', async () => {
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        ws: true,
        pathFilter: '/api', // Will not match '/test'
      });

      // Mock request with path that won't match
      const mockReq = createMockRequest({
        url: '/test',
        headers: {},
        socket: {} as unknown as Socket, // no server
      });

      const mockRes = createMockResponse();

      const mockNext = vi.fn();

      // Should not throw
      await expect(middleware(mockReq, mockRes, mockNext)).resolves.toBeUndefined();

      expect(mockNext).toHaveBeenCalled();
    });

    it('should handle multiple requests with missing server', async () => {
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        ws: true,
        pathFilter: '/api',
      });

      const mockNext = vi.fn();

      // Multiple requests without server
      for (let i = 0; i < 3; i++) {
        const mockReq = createMockRequest({
          url: '/other',
          headers: {},
          socket: {} as unknown as Socket,
        });

        const mockRes = createMockResponse();

        await expect(middleware(mockReq, mockRes, mockNext)).resolves.toBeUndefined();
      }

      expect(mockNext).toHaveBeenCalledTimes(3);
    });

    it('should handle ws:false with missing server', async () => {
      const middleware = createProxyMiddleware({
        target: mockWsTargetServer.url,
        ws: false, // ws disabled
        pathFilter: '/api',
      });

      const mockReq = createMockRequest({
        url: '/other',
        headers: {},
        socket: {} as unknown as Socket, // no server, but ws is disabled anyway
      });

      const mockRes = createMockResponse();

      const mockNext = vi.fn();

      await expect(middleware(mockReq, mockRes, mockNext)).resolves.toBeUndefined();

      expect(mockNext).toHaveBeenCalled();
    });
  });
});
