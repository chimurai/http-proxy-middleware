import * as http from 'node:http';

import { Mockttp, getLocal } from 'mockttp';
import * as request from 'supertest';

import { createProxyMiddleware } from './test-kit';

describe('http integration', () => {
  let mockTargetServer: Mockttp;

  beforeEach(async () => {
    mockTargetServer = getLocal();
    await mockTargetServer.start();
  });

  afterEach(async () => {
    await mockTargetServer.stop();
  });

  it('should work with raw node http RequestHandler', async () => {
    // echo the requested url, which is based on the received Host header (changeOrigin)
    await mockTargetServer.forGet('/get').thenCallback((req) => ({ json: { url: req.url } }));

    const handler = createProxyMiddleware({
      changeOrigin: true,
      target: mockTargetServer.url,
    });

    const server = http.createServer(handler);
    const response = await request(server).get('/get').expect(200);

    expect(response.ok).toBe(true);
    expect(response.body.url).toBe(`${mockTargetServer.url}/get`);
  });
});
