import type { Plugin } from '../../types.js';
import { definePlugin } from '../define-plugin.js';

export const trailerPlugin: Plugin = definePlugin((proxyServer, options) => {
  // Keep outgoing requests safe: never send Trailer declarations from proxy requests.
  proxyServer.on('proxyReq', (proxyReq) => {
    if (!proxyReq.headersSent) {
      proxyReq.removeHeader('trailer');
    }
  });

  // httpxy never forwards trailers, and a leftover declaration can crash Node (ERR_HTTP_TRAILER_INVALID)
  proxyServer.on('proxyRes', (proxyRes) => {
    if (!options.selfHandleResponse) {
      delete proxyRes.headers.trailer;
    }
  });
});
