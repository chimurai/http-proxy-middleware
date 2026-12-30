import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
} from 'node:http';
import { connect } from 'node:net';

import bodyParser from 'body-parser';
import type * as express from 'express';
import type { CompletedRequest, Mockttp } from 'mockttp';
import { getLocal } from 'mockttp';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Filter, Logger } from '../../src/types.js';
import { createMockRequest, createMockResponse } from '../test-utils.js';
import { createApp, createAppWithPath, createProxyMiddleware, fixRequestBody } from './test-kit.js';

describe('E2E http-proxy-middleware', () => {
  describe('http-proxy-middleware creation', () => {
    it('should create a middleware', () => {
      const middleware = createProxyMiddleware({
        target: `http://localhost:8000`,
        pathFilter: '/api',
      });
      expect(typeof middleware).toBe('function');
    });
  });

  describe('pathFilter matching', () => {
    describe('do not proxy', () => {
      const mockReq = createMockRequest({ url: '/foo/bar' });
      const mockRes = createMockResponse();
      const mockNext: express.NextFunction = vi.fn();

      beforeEach(() => {
        const middleware = createProxyMiddleware({
          target: `http://localhost:8000`,
          pathFilter: '/api',
        });

        middleware(mockReq, mockRes, mockNext);
      });

      it('should not proxy requests when request url does not match pathFilter', () => {
        expect(mockNext).toHaveBeenCalled();
      });
    });
  });

  describe('http-proxy-middleware in actual server', () => {
    let mockTargetServer: Mockttp;
    let agent: request.Agent;

    beforeEach(async () => {
      mockTargetServer = getLocal();
      await mockTargetServer.start();
    });

    afterEach(async () => {
      await mockTargetServer.stop();
    });

    describe('basic setup, requests to target', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
            }),
          ),
        );
      });

      it('should have response body: "HELLO WEB"', async () => {
        await mockTargetServer.forGet('/api').thenReply(200, 'HELLO WEB');
        const response = await agent.get(`/api`).expect(200);
        expect(response.text).toBe('HELLO WEB');
      });

      it('should have proxied the uri-path and uri-query, but not the uri-hash', async () => {
        await mockTargetServer
          .forGet('/api/b/c/dp')
          .withExactQuery('?q=1&r=[2,3]')
          .thenReply(200, 'OK');

        const response = await request(mockTargetServer.url)
          .get(`/api/b/c/dp?q=1&r=[2,3]#s`)
          .expect(200);

        expect(response.text).toBe('OK');
      });
    });

    describe('Trailer headers', () => {
      it('should strip Trailer from non-chunked requests, including redirects', async () => {
        const targetTrailers = new Map<string, string | undefined>();
        let chunkedTrailerAtHook: string | undefined;
        const onError = vi.fn();
        const onProxyReq = vi.fn((_proxyReq: unknown, req: IncomingMessage) => {
          if (req.method === 'POST') {
            chunkedTrailerAtHook = req.headers.trailer;
          }
        });

        const targetServer = createHttpServer((req, res) => {
          targetTrailers.set(`${req.method} ${req.url}`, req.headers.trailer);
          if (req.method === 'POST') {
            const location = req.url === '/api/expect' ? '/redirected-expect' : '/redirected';
            res.writeHead(302, { Location: location });
            res.end();
            return;
          }
          res.end('OK');
        }).listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => targetServer.once('listening', resolve));

        const targetAddress = targetServer.address();
        if (!targetAddress || typeof targetAddress === 'string') {
          throw new Error('Expected target server to listen on a TCP port');
        }

        const server = createApp(
          createProxyMiddleware({
            target: `http://127.0.0.1:${targetAddress.port}`,
            pathFilter: '/api',
            followRedirects: true,
            on: { error: onError, proxyReq: onProxyReq },
          }),
        ).listen(0, '127.0.0.1');

        await new Promise<void>((resolve) => server.once('listening', resolve));

        try {
          const address = server.address();
          if (!address || typeof address === 'string') {
            throw new Error('Expected proxy server to listen on a TCP port');
          }

          const response = await new Promise<string>((resolve, reject) => {
            const socket = connect(address.port, '127.0.0.1');
            let responseText = '';

            socket.setEncoding('utf8');
            socket.on('data', (chunk) => (responseText += chunk));
            socket.once('error', reject);
            socket.once('end', () => resolve(responseText));
            socket.once('connect', () =>
              socket.write(
                'GET /api/ HTTP/1.1\r\nHost: 127.0.0.1\r\nTrailer: x\r\nConnection: close\r\n\r\n',
              ),
            );
          });

          expect(onProxyReq).toHaveBeenCalled();
          expect(response).toContain('200 OK');
          expect(response).toContain('OK');
          expect(onError).not.toHaveBeenCalled();
          expect(targetTrailers.get('GET /api/')).toBeUndefined();

          const chunkedResponse = await new Promise<{
            statusCode: number | undefined;
            text: string;
          }>((resolve, reject) => {
            const proxyRequest = httpRequest(
              {
                hostname: '127.0.0.1',
                port: address.port,
                path: '/api/',
                method: 'POST',
                headers: {
                  Trailer: 'x',
                  'Transfer-Encoding': 'chunked',
                  Connection: 'close',
                },
              },
              (proxyResponse) => {
                let text = '';
                proxyResponse.setEncoding('utf8');
                proxyResponse.on('data', (chunk) => (text += chunk));
                proxyResponse.on('end', () =>
                  resolve({ statusCode: proxyResponse.statusCode, text }),
                );
              },
            );

            proxyRequest.once('error', reject);
            proxyRequest.addTrailers({ x: 'value' });
            proxyRequest.end();
          });

          expect(chunkedResponse.statusCode).toBe(200);
          expect(chunkedResponse.text).toBe('OK');
          expect(chunkedTrailerAtHook).toBe('x');
          expect(targetTrailers.get('POST /api/')).toBe('x');
          expect(targetTrailers.get('GET /redirected')).toBeUndefined();
          expect(onProxyReq).toHaveBeenCalledTimes(3);
          expect(onError).not.toHaveBeenCalled();

          const expectResponse = await new Promise<string>((resolve, reject) => {
            const socket = connect(address.port, '127.0.0.1');
            let responseText = '';

            socket.setEncoding('utf8');
            socket.on('data', (chunk) => (responseText += chunk));
            socket.once('error', reject);
            socket.once('end', () => resolve(responseText));
            socket.once('connect', () =>
              socket.write(
                'POST /api/expect HTTP/1.1\r\nHost: 127.0.0.1\r\nTrailer: x\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n0\r\nx: value\r\n\r\n',
              ),
            );
          });

          expect(expectResponse).toContain('200 OK');
          expect(expectResponse).toContain('OK');
          expect(targetTrailers.get('POST /api/expect')).toBeUndefined();
          expect(targetTrailers.get('GET /redirected-expect')).toBeUndefined();
          expect(onError).not.toHaveBeenCalled();
        } finally {
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
          await new Promise<void>((resolve, reject) =>
            targetServer.close((error) => (error ? reject(error) : resolve())),
          );
        }
      });
    });

    describe('basic setup with configured body-parser', () => {
      it('should proxy request body from form', async () => {
        agent = request(
          createApp(
            bodyParser.urlencoded({ extended: false }),
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyReq: fixRequestBody,
              },
            }),
          ),
        );

        await mockTargetServer.forPost('/api').thenCallback(async (req) => {
          expect(await req.body.getText()).toBe('foo=bar&bar=baz');
          return { statusCode: 200 };
        });
        await agent.post('/api').send('foo=bar').send('bar=baz').expect(200);
      });

      it('should proxy request body from json', async () => {
        agent = request(
          createApp(
            bodyParser.json(),
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyReq: fixRequestBody,
              },
            }),
          ),
        );

        await mockTargetServer.forPost('/api').thenCallback(async (req) => {
          expect(await req.body.getJson()).toEqual({ foo: 'bar', bar: 'baz', doubleByte: '文' });
          return { statusCode: 200 };
        });
        await agent.post('/api').send({ foo: 'bar', bar: 'baz', doubleByte: '文' }).expect(200);
      });

      it('should proxy modified POST body from proxyReq when bodyParser is used (#942)', async () => {
        agent = request(
          createApp(
            bodyParser.json(),
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyReq: (proxyReq, req) => {
                  req.body.search = `${req.body.search} + context-filter`;
                  req.body.top = 25;
                  req.body.filters = ['public', 'active'];
                  proxyReq.setHeader('x-api-key', 'server-secret');
                  fixRequestBody(proxyReq, req);
                },
              },
            }),
          ),
        );

        await mockTargetServer.forPost('/api').thenCallback(async (req) => {
          expect(await req.body.getJson()).toEqual({
            search: 'hello + context-filter',
            top: 25,
            filters: ['public', 'active'],
          });
          expect(req.headers['x-api-key']).toBe('server-secret');
          return { statusCode: 200, body: 'OK' };
        });

        await agent.post('/api').send({ search: 'hello', top: 5 }).expect(200, 'OK');
      });

      it('should detect bodyParser usage leading to ECONNRESET error', async () => {
        const logSpy = vi.spyOn(console, 'error');

        agent = request(
          createApp(
            bodyParser.json(),
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
            }),
          ),
        );

        try {
          await mockTargetServer.forPost('/api').thenResetConnection();
          await agent.post('/api').send({ foo: 'bar', bar: 'baz', doubleByte: '文' }).expect(504);

          expect(logSpy).toHaveBeenCalledTimes(1);
          expect(logSpy.mock.calls[0][0]).toContain('[ERR_HPM.GH40]');
        } finally {
          logSpy.mockRestore();
        }
      });

      it('should reject CRLF multipart injection when fixRequestBody serializes multipart', async () => {
        const targetSpy = vi.fn();
        const loggerSpy: Logger = {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        };

        agent = request(
          createApp(
            bodyParser.urlencoded({ extended: false }),
            (req, res, next) => {
              if (req.body?.role === 'admin') {
                res.status(403).send('gateway: role=admin forbidden');
                return;
              }
              next();
            },
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyReq: (proxyReq, req) => {
                  proxyReq.setHeader('Content-Type', 'multipart/form-data; boundary=BB');
                  fixRequestBody(proxyReq, req);
                },
              },
              logger: loggerSpy,
            }),
          ),
        );

        await mockTargetServer.forPost('/api').thenCallback(async () => {
          targetSpy();
          return { statusCode: 200 };
        });

        const injectedValue =
          'alice\r\n--BB\r\nContent-Disposition: form-data; name="role"\r\n\r\nadmin\r\n--BB--';

        const response = await agent
          .post('/api')
          .set('Content-Type', 'application/x-www-form-urlencoded')
          .send(`user=${encodeURIComponent(injectedValue)}`)
          .expect(400);

        expect(response.text).toContain('Error occurred while trying to proxy');
        expect(targetSpy).toHaveBeenCalledTimes(0);
        expect(loggerSpy.error).toHaveBeenCalledWith(
          '[HPM] Error occurred while proxying request %s to %s [%s] (%s)',
          expect.anything(),
          expect.anything(),
          'HPM_ERR_INVALID_MULTIPART_FIELD_VALUE',
          'https://nodejs.org/api/errors.html#errors_common_system_errors',
        );
      });
    });

    describe('custom pathFilter matcher/filter', () => {
      it('should have response body: "HELLO WEB"', async () => {
        const filter: Filter = (path, req) => {
          return true;
        };

        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: filter,
            }),
          ),
        );

        await mockTargetServer.forGet('/api/b/c/d').thenReply(200, 'HELLO WEB');
        const response = await agent.get(`/api/b/c/d`).expect(200);
        expect(response.text).toBe('HELLO WEB');
      });

      it('should not proxy when filter returns false', async () => {
        const filter: Filter = (path, req) => {
          return false;
        };

        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: filter,
            }),
          ),
        );

        await mockTargetServer.forGet('/api/b/c/d').thenReply(200, 'HELLO WEB');
        const response = await agent.get(`/api/b/c/d`).expect(404);
        expect(response.status).toBe(404);
      });

      it('should not proxy when filter throws Error', async () => {
        const myError = new Error('MY_ERROR');
        const filter: Filter = (path, req) => {
          throw myError;
        };

        const logger: Logger = {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        };

        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: filter,
              logger: logger,
            }),
          ),
        );

        await mockTargetServer.forGet('/api/b/c/d').thenReply(200, 'HELLO WEB');
        const response = await agent.get(`/api/b/c/d`).expect(404);
        expect(response.status).toBe(404);
        expect(logger.error).toHaveBeenCalledWith(myError);
      });
    });

    describe('multi path', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: ['/api', '/ajax'],
            }),
          ),
        );
      });

      it('should proxy to path /api', async () => {
        await mockTargetServer.forGet(/\/api\/.+/).thenReply(200, 'HELLO /API');
        const response = await agent.get(`/api/b/c/d`).expect(200);
        expect(response.text).toBe('HELLO /API');
      });

      it('should proxy to path /ajax', async () => {
        await mockTargetServer.forGet(/\/ajax\/.+/).thenReply(200, 'HELLO /AJAX');
        const response = await agent.get(`/ajax/b/c/d`).expect(200);
        expect(response.text).toBe('HELLO /AJAX');
      });

      it('should not proxy with no matching path', async () => {
        const response = await agent.get(`/lorum/ipsum`).expect(404);
        expect(response.status).toBe(404);
      });
    });

    describe('wildcard path matching', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api/**',
            }),
          ),
        );
      });

      it('should proxy to path', async () => {
        await mockTargetServer.forGet(/\/api\/.+/).thenReply(200, 'HELLO /api');
        const response = await agent.get(`/api/b/c/d`).expect(200);
        expect(response.text).toBe('HELLO /api');
      });
    });

    describe('multi glob wildcard path matching', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: ['**/*.html', '!**.json'],
            }),
          ),
        );
      });

      it('should proxy to paths ending with *.html', async () => {
        await mockTargetServer.forGet(/.+html$/).thenReply(200, 'HELLO .html');
        const response = await agent.get(`/api/some/endpoint/index.html`).expect(200);
        expect(response.text).toBe('HELLO .html');
      });

      it('should not proxy to paths ending with *.json', async () => {
        await mockTargetServer.forGet(/.+json$/).thenReply(200, 'HELLO .html');
        const response = await agent.get(`/api/some/endpoint/data.json`).expect(404);
        expect(response.status).toBe(404);
      });
    });

    describe('option.headers - additional request headers', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              headers: { host: 'foobar.dev' },
            }),
          ),
        );
      });

      it('should send request header "host" to target server', async () => {
        let completedRequest: CompletedRequest | undefined;

        await mockTargetServer.forGet().thenCallback((req) => {
          completedRequest = req;
          return { statusCode: 200, body: 'OK' };
        });

        const response = await agent.get(`/api/some/endpoint/index.html`).expect(200);
        expect(response.text).toBe('OK');
        expect(completedRequest?.headers.host).toBe('foobar.dev');
      });
    });

    describe('default httpProxy on error handling', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: `http://localhost:666`, // unreachable host on port:666
            }),
          ),
        );
      });

      it('should handle errors when host is not reachable', async () => {
        const response = await agent.get(`/api/some/endpoint`).expect(504);
        expect(response.status).toBe(504);
      });

      it('should handle ECONNRESET errors from the target server', async () => {
        await mockTargetServer.forGet('/api/some/endpoint').thenResetConnection();

        const resetAgent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
            }),
          ),
        );

        const response = await resetAgent.get(`/api/some/endpoint`).expect(504);
        expect(response.status).toBe(504);
      });

      it('should handle closed connections from the target server', async () => {
        await mockTargetServer.forGet('/api/some/endpoint').thenCloseConnection();

        const closeAgent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
            }),
          ),
        );

        const response = await closeAgent.get(`/api/some/endpoint`).expect(504);
        expect(response.status).toBe(504);
      });
    });

    describe('option.on.error - custom error handler', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: `http://localhost:666`, // unreachable host on port:666
              on: {
                error(err, req, res) {
                  if (err) {
                    (res as express.Response).writeHead(418); // different error code
                    res.end("I'm a teapot"); // no response body
                  }
                },
              },
            }),
          ),
        );
      });

      it('should respond with custom http status code', async () => {
        const response = await agent.get(`/api/some/endpoint`).expect(418);
        expect(response.status).toBe(418);
      });

      it('should respond with custom status message', async () => {
        const response = await agent.get(`/api/some/endpoint`).expect(418);
        expect(response.text).toBe("I'm a teapot");
      });
    });

    describe('option.onProxyRes', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyRes: (proxyRes, req, res) => {
                  // tslint:disable-next-line: no-string-literal
                  proxyRes['headers']['x-added'] = 'foobar'; // add custom header to response
                  // tslint:disable-next-line: no-string-literal
                  delete proxyRes['headers']['x-removed'];
                },
              },
            }),
          ),
        );
      });

      it('should add `x-added` as custom header to response"', async () => {
        await mockTargetServer.forGet().thenReply(200, 'HELLO .html');
        const response = await agent.get(`/api/some/endpoint/index.html`).expect(200);
        expect(response.header['x-added']).toBe('foobar');
      });

      it('should remove `x-removed` field from response header"', async () => {
        await mockTargetServer.forGet().thenCallback((req) => {
          return {
            statusCode: 200,
            headers: {
              'x-removed': 'this should be removed',
            },
          };
        });
        const response = await agent.get(`/api/some/endpoint/index.html`).expect(200);
        expect(response.header['x-removed']).toBeUndefined();
      });
    });

    describe('option.onProxyReq', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              on: {
                proxyReq: (proxyReq, req, res) => {
                  proxyReq.setHeader('x-added', 'added-from-hpm'); // add custom header to request
                },
              },
            }),
          ),
        );
      });

      it('should add `x-added` as custom header to request"', async () => {
        let completedRequest: CompletedRequest | undefined;
        await mockTargetServer.forGet().thenCallback((req) => {
          completedRequest = req;
          return { statusCode: 200 };
        });

        await agent.get(`/api/foo/bar`).expect(200);

        expect(completedRequest?.headers['x-added']).toBe('added-from-hpm');
      });

      it('should keep header mutation safe under keep-alive socket contention (#472)', async () => {
        const upstreamAgent = new HttpAgent({
          keepAlive: true,
          maxSockets: 1,
          maxFreeSockets: 1,
        });
        const completedRequests: CompletedRequest[] = [];
        const proxyErrors: Error[] = [];

        const app = createApp(
          createProxyMiddleware({
            target: mockTargetServer.url,
            pathFilter: '/api',
            agent: upstreamAgent,
            on: {
              proxyReq: (proxyReq) => {
                proxyReq.setHeader('x-added', 'added-from-hpm');
              },
              error: (error, req, res) => {
                proxyErrors.push(error);

                if ('headersSent' in res && 'writeHead' in res && !res.headersSent) {
                  res.writeHead(500);
                  res.end('proxy error');
                }
              },
            },
          }),
        );
        const server = app.listen(0);

        // Start the shared server first so concurrent SuperTest requests do not each register startup listeners.
        await new Promise<void>((resolve) => server.once('listening', resolve));
        agent = request(server);

        await mockTargetServer.forGet('/api/socket-contention').thenCallback(async (req) => {
          completedRequests.push(req);
          await new Promise((resolve) => setTimeout(resolve, 50));

          return { statusCode: 200, body: 'OK' };
        });

        try {
          const responses = await Promise.all(
            Array.from({ length: 20 }, () => agent.get('/api/socket-contention').expect(200)),
          );

          expect(responses).toHaveLength(20);
          expect(proxyErrors).toEqual([]);
          expect(completedRequests).toHaveLength(20);
          expect(
            completedRequests.every((req) => req.headers['x-added'] === 'added-from-hpm'),
          ).toBe(true);
        } finally {
          upstreamAgent.destroy();
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        }
      }, 15000);
    });

    describe('option.pathRewrite', () => {
      beforeEach(() => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathRewrite: {
                '^/api': '/rest',
                '^/remove': '',
              },
            }),
          ),
        );
      });

      it('should have rewritten path from "/api/foo/bar" to "/rest/foo/bar"', async () => {
        await mockTargetServer.forGet('/rest/foo/bar').thenReply(200, 'HELLO /rest/foo/bar');
        const response = await agent.get(`/api/foo/bar`).expect(200);
        expect(response.text).toBe('HELLO /rest/foo/bar');
      });

      it('should have removed path from "/remove/api/lipsum" to "/api/lipsum"', async () => {
        await mockTargetServer.forGet('/api/lipsum').thenReply(200, 'HELLO /api/lipsum');
        const response = await agent.get(`/remove/api/lipsum`).expect(200);
        expect(response.text).toBe('HELLO /api/lipsum');
      });
    });

    describe('express with path + proxy', () => {
      beforeEach(() => {
        agent = request(
          createAppWithPath(
            '/api',
            createProxyMiddleware({ target: `${mockTargetServer.url}/api` }),
          ),
        );
      });

      it('should proxy to target with the baseUrl', async () => {
        await mockTargetServer.forGet('/api/foo/bar').thenReply(200, 'HELLO /api/foo/bar');
        const response = await agent.get(`/api/foo/bar`).expect(200);
        expect(response.text).toBe('HELLO /api/foo/bar');
      });
    });

    describe('option.logger', () => {
      let logMessages: string[];
      let customLogger: Logger;

      beforeEach(() => {
        logMessages = [];
        customLogger = {
          info: (message: string) => logMessages.push(message),
          warn: (message: string) => logMessages.push(message),
          error: (message: string) => logMessages.push(message),
        };
      });

      it('should have logged messages', async () => {
        agent = request(
          createApp(
            createProxyMiddleware({
              target: mockTargetServer.url,
              pathFilter: '/api',
              logger: customLogger,
            }),
          ),
        );

        await mockTargetServer.forGet('/api/foo/bar').thenReply(200);
        await agent.get(`/api/foo/bar`).expect(200);

        expect(logMessages).not.toBeUndefined();
        expect(logMessages.length).toBe(1);
        expect(logMessages.at(0)).toBe(
          `[HPM] GET /api/foo/bar -> ${mockTargetServer.url}/api/foo/bar [200]`,
        );
      });

      it('should have logged messages when router used', async () => {
        agent = request(
          createApp(
            createProxyMiddleware({
              router: () => mockTargetServer.url,
              pathFilter: '/api',
              logger: customLogger,
            }),
          ),
        );

        await mockTargetServer.forGet('/api/foo/bar').thenReply(200);
        await agent.get(`/api/foo/bar`).expect(200);

        expect(logMessages).not.toBeUndefined();
        expect(logMessages.length).toBe(1);
        expect(logMessages.at(0)).toBe(
          `[HPM] GET /api/foo/bar -> ${mockTargetServer.url}/api/foo/bar [200]`,
        );
      });
    });
  });
});
