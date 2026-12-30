import type * as http from 'node:http';

import type { Options } from '../types.js';

export function getOptionHeader<
  TReq extends http.IncomingMessage = http.IncomingMessage,
  TRes extends http.ServerResponse = http.ServerResponse,
>(
  headers: Options<TReq, TRes>['headers'] | undefined,
  name: string,
): string | string[] | undefined {
  if (!headers) {
    return undefined;
  }

  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === name) {
      return value as string | string[] | undefined;
    }
  }

  return undefined;
}

export function isChunkedTransferEncoding(value: string | string[] | undefined): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => /(^|,)\s*chunked\s*(,|$)/i.test(entry));
  }

  if (typeof value === 'string') {
    return /(^|,)\s*chunked\s*(,|$)/i.test(value);
  }

  return false;
}

export function removeRequestTrailerHeader<
  TReq extends http.IncomingMessage = http.IncomingMessage,
  TRes extends http.ServerResponse = http.ServerResponse,
>(req: TReq, options: Options<TReq, TRes>): void {
  const requestTransferEncoding = req.headers['transfer-encoding'];
  const overrideTransferEncoding = getOptionHeader(options.headers, 'transfer-encoding');
  const outgoingTransferEncoding = overrideTransferEncoding ?? requestTransferEncoding;
  const isOutgoingChunked = isChunkedTransferEncoding(outgoingTransferEncoding);

  const hasExpect = req.headers.expect !== undefined || getOptionHeader(options.headers, 'expect');
  // followRedirects may also be a number (max redirects)
  const shouldForceRemoveForRedirectSafety = Boolean(options.followRedirects) && Boolean(hasExpect);
  const isUpgradeRequest = req.headers.upgrade !== undefined;
  const shouldRemoveEarly =
    !isOutgoingChunked || shouldForceRemoveForRedirectSafety || isUpgradeRequest;

  if (shouldRemoveEarly) {
    delete req.headers.trailer;

    if (options.headers) {
      options.headers = Object.fromEntries(
        Object.entries(options.headers).filter(([name]) => name.toLowerCase() !== 'trailer'),
      );
    }
  }
}
