import type * as httpProxy from 'http-proxy';
import type { Options } from './types';

export function init(proxy: httpProxy, options: Options): void {
  // Keep outgoing requests safe: never send Trailer declarations from proxy requests.
  proxy.on('proxyReq', (proxyReq) => {
    // follow-redirects wraps the real request and has no headersSent of its own
    const request = (proxyReq as any)._currentRequest ?? proxyReq;
    if (!request.headersSent) {
      proxyReq.removeHeader('trailer');
    }
  });

  // http-proxy never forwards trailers, and a leftover declaration can crash Node (ERR_HTTP_TRAILER_INVALID)
  proxy.on('proxyRes', (proxyRes) => {
    if (!options.selfHandleResponse) {
      delete proxyRes.headers.trailer;
    }
  });
}
