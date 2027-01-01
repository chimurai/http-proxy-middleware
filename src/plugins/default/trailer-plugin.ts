import type { Plugin } from '../../types';

export const trailerPlugin: Plugin = (proxyServer, options) => {
  // Keep outgoing requests safe: never send Trailer declarations from proxy requests.
  proxyServer.on('proxyReq', (proxyReq) => {
    // follow-redirects wraps the real request and has no headersSent of its own
    const request = (proxyReq as any)._currentRequest ?? proxyReq;
    if (!request.headersSent) {
      proxyReq.removeHeader('trailer');
    }
  });

  // http-proxy never forwards trailers, and a leftover declaration can crash Node (ERR_HTTP_TRAILER_INVALID)
  proxyServer.on('proxyRes', (proxyRes) => {
    if (!options.selfHandleResponse) {
      delete proxyRes.headers.trailer;
    }
  });
};
