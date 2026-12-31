import { Mockttp, getLocal } from 'mockttp';
import * as request from 'supertest';
import * as zlib from 'zlib';

import { createProxyMiddleware, responseInterceptor } from '../../src';
import { createApp } from './test-kit';

describe('responseInterceptor()', () => {
  let agent: request.Agent;
  let mockTargetServer: Mockttp;

  beforeEach(async () => {
    mockTargetServer = getLocal();
    await mockTargetServer.start();
  });

  afterEach(async () => {
    await mockTargetServer.stop();
  });

  describe('intercept responses', () => {
    beforeEach(async () => {
      await mockTargetServer.forGet('/json').thenJson(200, { source: 'target' });
      await mockTargetServer
        .forGet('/image')
        .thenReply(200, 'PNG', { 'content-type': 'image/png' });

      agent = request(
        createApp(
          createProxyMiddleware({
            target: mockTargetServer.url,
            changeOrigin: true, // for vhosted sites, changes host header to match to target's host
            selfHandleResponse: true,
            on: {
              proxyRes: responseInterceptor(async (responseBuffer, proxyRes, req, res) => {
                res.setHeader('content-type', 'application/json; charset=utf-8');
                return JSON.stringify({ foo: 'bar', favorite: '叉燒包' });
              }),
            },
          }),
        ),
      );
    });

    it('should return totally different response from target /json', async () => {
      const response = await agent.get(`/json`).expect(200);
      expect(response.body.foo).toEqual('bar');
    });

    it('should return totally different response from target /image', async () => {
      const response = await agent
        .get(`/image`)
        .expect('Content-Type', 'application/json; charset=utf-8')
        .expect(200);
      expect(response.body.foo).toEqual('bar');
    });

    it('should support double bytes characters for /json', async () => {
      const response = await agent.get(`/json`).expect(200);
      expect(response.body.favorite).toEqual('叉燒包');
    });
  });

  describe('intercept responses with original headers', () => {
    beforeEach(async () => {
      await mockTargetServer.forGet('/cookies/set/cookie/monster').thenReply(302, '', {
        'access-control-allow-origin': '*',
        date: new Date().toUTCString(),
        'set-cookie': 'cookie=monster; Path=/',
      });

      agent = request(
        createApp(
          createProxyMiddleware({
            target: mockTargetServer.url,
            changeOrigin: true, // for vhosted sites, changes host header to match to target's host
            selfHandleResponse: true,
            on: {
              proxyRes: responseInterceptor(async (responseBuffer, proxyRes, req, res) => {
                return responseBuffer;
              }),
            },
          }),
        ),
      );
    });

    it('should proxy and return original headers from /cookies/set/cookie/monster', async () => {
      return agent
        .get(`/cookies/set/cookie/monster`)
        .expect('Access-Control-Allow-Origin', '*')
        .expect('Date', /.+/)
        .expect('set-cookie', /.*cookie=monster.*/)
        .expect(302);
    });
  });

  describe('intercept compressed responses', () => {
    const replyCompressed = async (
      path: string,
      encoding: string,
      compress: (data: string) => Buffer,
      body: object,
    ) => {
      await mockTargetServer.forGet(path).thenReply(200, compress(JSON.stringify(body)), {
        'content-encoding': encoding,
        'content-type': 'application/json; charset=utf-8',
      });
    };

    beforeEach(async () => {
      await replyCompressed('/brotli', 'br', zlib.brotliCompressSync, { brotli: true });
      await replyCompressed('/gzip', 'gzip', zlib.gzipSync, { gzipped: true });
      await replyCompressed('/deflate', 'deflate', zlib.deflateSync, { deflated: true });

      agent = request(
        createApp(
          createProxyMiddleware({
            target: mockTargetServer.url,
            changeOrigin: true, // for vhosted sites, changes host header to match to target's host
            selfHandleResponse: true,
            on: {
              proxyRes: responseInterceptor(async (buffer) => buffer),
            },
          }),
        ),
      );
    });

    it('should return decompressed brotli response from /brotli', async () => {
      const response = await agent.get(`/brotli`).expect(200);
      expect(response.body.brotli).toBe(true);
    });

    it('should return decompressed gzipped response from /gzip', async () => {
      const response = await agent.get(`/gzip`).expect(200);
      expect(response.body.gzipped).toBe(true);
    });

    it('should return decompressed deflated response from /deflate', async () => {
      const response = await agent.get(`/deflate`).expect(200);
      expect(response.body.deflated).toBe(true);
    });
  });
});
