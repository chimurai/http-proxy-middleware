import type * as http from 'node:http';

import { describe, expect, it } from 'vitest';

import type { Options } from '../../../src/types.js';
import {
  getOptionHeader,
  isChunkedTransferEncoding,
  removeRequestTrailerHeader,
} from '../../../src/utils/headers.js';

function createRequest(headers: http.IncomingHttpHeaders = {}): http.IncomingMessage {
  return { headers } as http.IncomingMessage;
}

describe('header utilities', () => {
  describe('getOptionHeader()', () => {
    it('finds header names case-insensitively', () => {
      expect(getOptionHeader({ 'Transfer-Encoding': 'chunked' }, 'transfer-encoding')).toBe(
        'chunked',
      );
    });

    it('returns undefined for missing headers', () => {
      expect(getOptionHeader(undefined, 'expect')).toBeUndefined();
      expect(getOptionHeader({}, 'expect')).toBeUndefined();
    });
  });

  describe('isChunkedTransferEncoding()', () => {
    it.each([
      ['chunked', true],
      ['gzip, chunked', true],
      ['CHUNKED', true],
      [['gzip', 'chunked'], true],
      ['gzip', false],
      [undefined, false],
    ])('detects chunked encoding in %j', (value, expected) => {
      expect(isChunkedTransferEncoding(value as string | string[] | undefined)).toBe(expected);
    });
  });

  describe('removeRequestTrailerHeader()', () => {
    it('preserves Trailer for a chunked request', () => {
      const req = createRequest({
        'transfer-encoding': 'chunked',
        trailer: 'X-Checksum',
      });
      const options: Options = {
        headers: { 'X-Test': 'value' },
      };

      removeRequestTrailerHeader(req, options);

      expect(req.headers.trailer).toBe('X-Checksum');
      expect(options.headers).toEqual({ 'X-Test': 'value' });
    });

    it('uses an override transfer encoding', () => {
      const req = createRequest({ 'transfer-encoding': 'gzip', trailer: 'X-Checksum' });
      const options: Options = {
        headers: { 'Transfer-Encoding': 'chunked', Trailer: 'X-Checksum' },
      };

      removeRequestTrailerHeader(req, options);

      expect(req.headers.trailer).toBe('X-Checksum');
      expect(options.headers).toEqual({
        'Transfer-Encoding': 'chunked',
        Trailer: 'X-Checksum',
      });
    });

    it('removes Trailer for non-chunked requests', () => {
      const req = createRequest({ 'transfer-encoding': 'gzip', trailer: 'X-Checksum' });
      const options: Options = {
        headers: { Trailer: 'X-Checksum', 'X-Test': 'value' },
      };

      removeRequestTrailerHeader(req, options);

      expect(req.headers.trailer).toBeUndefined();
      expect(options.headers).toEqual({ 'X-Test': 'value' });
    });

    it('removes Trailer for followRedirects requests with Expect', () => {
      const req = createRequest({ 'transfer-encoding': 'chunked', expect: '100-continue' });
      req.headers.trailer = 'X-Checksum';
      const options: Options = { followRedirects: true };

      removeRequestTrailerHeader(req, options);

      expect(req.headers.trailer).toBeUndefined();
    });

    it('removes Trailer for upgrade requests', () => {
      const req = createRequest({ 'transfer-encoding': 'chunked', upgrade: 'websocket' });
      req.headers.trailer = 'X-Checksum';

      removeRequestTrailerHeader(req, {});

      expect(req.headers.trailer).toBeUndefined();
    });
  });
});
