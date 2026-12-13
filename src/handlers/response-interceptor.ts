import type * as http from 'node:http';
import * as zlib from 'node:zlib';

import { Debug } from '../debug.js';
import { getFunctionName } from '../utils/function.js';

const debug = Debug.extend('response-interceptor');

type Interceptor<TReq = http.IncomingMessage, TRes = http.ServerResponse> = (
  buffer: Buffer,
  proxyRes: http.IncomingMessage,
  req: TReq,
  res: TRes,
) => Promise<Buffer | string>;

/**
 * Intercept responses from upstream.
 * Automatically decompress (deflate, gzip, brotli, zstd).
 * Give developer the opportunity to modify intercepted Buffer and http.ServerResponse
 *
 * NOTE: must set options.selfHandleResponse=true (prevent automatic call of res.end())
 *
 * @example
 *
 * ```ts
 * createProxyMiddleware({
 *   target: 'http://example.com',
 *   selfHandleResponse: true, // MUST set selfHandleResponse=true
 *   on: {
 *     proxyRes: responseInterceptor(async (buffer, proxyRes, req, res) => {
 *       // modify intercepted buffer and return modified buffer
 *       const modifiedBuffer = Buffer.from(buffer.toString().replace(/Example/g, 'Demo'), 'utf8');
 *       return modifiedBuffer;
 *     }),
 *   }
 * });
 * ```
 */
export function responseInterceptor<
  TReq extends http.IncomingMessage = http.IncomingMessage,
  TRes extends http.ServerResponse = http.ServerResponse,
>(interceptor: Interceptor<TReq, TRes>) {
  return async function proxyResResponseInterceptor(
    proxyRes: http.IncomingMessage,
    req: TReq,
    res: TRes,
  ): Promise<void> {
    debug('intercept proxy response');
    const originalProxyRes = proxyRes;
    const chunks: Buffer[] = [];
    let bufferLength = 0;

    // Bodyless responses (HEAD, 1xx, 204, 304) must not be decompressed.
    const contentEncoding = isBodylessResponse(proxyRes.statusCode, req.method)
      ? undefined
      : proxyRes.headers['content-encoding'];

    // decompress proxy response
    const _proxyRes = decompress(proxyRes, contentEncoding);

    // collect data chunks and concatenate once on end to avoid repeated full-buffer copies
    _proxyRes.on('data', (chunk) => {
      const chunkBuffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(chunkBuffer);
      bufferLength += chunkBuffer.length; // precalculate Buffer length for slightly better performance on Buffer.concat()
    });

    _proxyRes.on('end', async () => {
      const buffer = Buffer.concat(chunks, bufferLength);
      chunks.length = 0; // clear chunks array
      bufferLength = 0;

      try {
        // copy original headers
        copyHeaders(proxyRes, res);

        // RFC 9110: HEAD and 1xx/204/304 responses do not include content.
        // End the response after headers to avoid writing an invalid body.
        if (isBodylessResponse(proxyRes.statusCode, req.method)) {
          res.end();
          return;
        }

        // call interceptor with intercepted response (buffer)
        debug('call interceptor function: %s', getFunctionName(interceptor));
        const interceptedBuffer = Buffer.from(
          await interceptor(buffer, originalProxyRes, req, res),
        );

        // set correct content-length (with double byte character support)
        debug('set content-length: %s', Buffer.byteLength(interceptedBuffer));

        // Buffered responses cannot preserve trailer framing.
        // Remove trailer declaration (and transfer-encoding just in case) before setting content-length.
        res.removeHeader('trailer');
        res.removeHeader('transfer-encoding');
        res.setHeader('content-length', Buffer.byteLength(interceptedBuffer));

        debug('write intercepted response');
        res.write(interceptedBuffer);
        res.end();
      } catch (error) {
        // A throwing interceptor (or one returning no body) must not leave
        // the response hanging or crash the process with an unhandled rejection.
        debug('error in response interceptor: %O', error);
        endWithError(res, 500, 'Error in response interceptor', error);
      }
    });

    _proxyRes.on('error', (error) => {
      chunks.length = 0; // clear chunks array
      bufferLength = 0;
      endWithError(res, 502, `Error fetching proxied request: ${error.message}`, error);
    });
  };
}

function endWithError<TRes extends http.ServerResponse = http.ServerResponse>(
  res: TRes,
  statusCode: number,
  message: string,
  error: unknown,
): void {
  if (res.writableEnded) {
    return;
  }

  if (res.headersSent) {
    // The status line and headers are already on the wire, so the only
    // honest signal left is to abort the response.
    res.destroy(error instanceof Error ? error : new Error(message));
    return;
  }

  res.statusCode = statusCode;
  res.statusMessage = statusCode === 502 ? 'Bad Gateway' : 'Internal Server Error';
  // The copied content-length and content-type describe the upstream
  // body, not this one.
  res.removeHeader('content-length');
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(message);
}

function isBodylessResponse(statusCode?: number, method?: string): boolean {
  return (
    method?.toUpperCase() === 'HEAD' ||
    (statusCode !== undefined &&
      ((statusCode >= 100 && statusCode < 200) || statusCode === 204 || statusCode === 304))
  );
}

/**
 * Streaming decompression of proxy response
 * source: https://github.com/apache/superset/blob/9773aba522e957ed9423045ca153219638a85d2f/superset-frontend/webpack.proxy-config.js#L116
 */
function decompress<TReq extends http.IncomingMessage = http.IncomingMessage>(
  proxyRes: TReq,
  contentEncoding?: string,
): TReq | zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | zlib.ZstdDecompress {
  let _proxyRes: TReq | zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | zlib.ZstdDecompress =
    proxyRes;
  let decompress;

  switch (contentEncoding) {
    case 'gzip':
      decompress = zlib.createGunzip();
      break;
    case 'br':
      decompress = zlib.createBrotliDecompress();
      break;
    case 'deflate':
      decompress = zlib.createInflate();
      break;
    case 'zstd':
      decompress = zlib.createZstdDecompress();
      break;
    default:
      break;
  }

  if (decompress) {
    debug(`decompress proxy response with 'content-encoding': %s`, contentEncoding);
    _proxyRes.pipe(decompress);
    _proxyRes = decompress;
  }

  return _proxyRes;
}

/**
 * Copy original headers
 * https://github.com/apache/superset/blob/9773aba522e957ed9423045ca153219638a85d2f/superset-frontend/webpack.proxy-config.js#L78
 */
function copyHeaders<TRes extends http.ServerResponse = http.ServerResponse>(
  originalResponse: http.IncomingMessage,
  response: TRes,
): void {
  debug('copy original response headers');

  if (originalResponse.statusCode) {
    response.statusCode = originalResponse.statusCode;
  }
  if (originalResponse.statusMessage) {
    response.statusMessage = originalResponse.statusMessage;
  }

  if (response.setHeader) {
    let keys = Object.keys(originalResponse.headers);

    // ignore encoding/framing headers that are incompatible with buffered interception
    keys = keys.filter(
      (key) => !['content-encoding', 'transfer-encoding', 'trailer'].includes(key),
    );

    keys.forEach((key) => {
      let value = originalResponse.headers[key];

      if (key === 'set-cookie' && value) {
        // remove cookie domain
        value = Array.isArray(value) ? value : [value];
        value = value.map((x) => x.replace(/Domain=[^;]+?/i, ''));
      }

      response.setHeader(key, value as number | string | string[]);
    });
  } else {
    if ('headers' in response) {
      response.headers = originalResponse.headers;
    }
  }
}
