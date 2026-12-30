import { Debug } from '../../debug.js';
import type { Plugin } from '../../types.js';
import { isChunkedTransferEncoding } from '../../utils/headers.js';
import { definePlugin } from '../define-plugin.js';

const debug = Debug.extend('remove-invalid-trailer-header-plugin');

export const removeInvalidTrailerHeaderPlugin: Plugin = definePlugin((proxyServer) => {
  proxyServer.on('proxyReq', (proxyReq, req) => {
    const requestWasChunked = isChunkedTransferEncoding(req.headers['transfer-encoding']);
    const proxyRequestIsChunked = isChunkedTransferEncoding(
      proxyReq.getHeader('transfer-encoding'),
    );

    if (
      requestWasChunked &&
      !proxyRequestIsChunked &&
      proxyReq.getHeader('trailer') !== undefined &&
      !proxyReq.headersSent
    ) {
      debug('removing invalid trailer header from redirected request');
      proxyReq.removeHeader('trailer');
    }
  });
});
