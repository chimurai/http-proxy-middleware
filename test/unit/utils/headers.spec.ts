import { describe, expect, it } from 'vitest';

import { isChunkedTransferEncoding } from '../../../src/utils/headers.js';

describe('isChunkedTransferEncoding()', () => {
  it('should return false when transfer encoding is undefined', () => {
    expect(isChunkedTransferEncoding(undefined)).toBe(false);
  });

  it('should return false when transfer encoding does not include chunked', () => {
    expect(isChunkedTransferEncoding('gzip')).toBe(false);
  });

  it('should return true for chunked transfer encoding', () => {
    expect(isChunkedTransferEncoding('chunked')).toBe(true);
  });

  it('should match chunked case-insensitively in a comma-separated value', () => {
    expect(isChunkedTransferEncoding('gzip, CHUNKED')).toBe(true);
  });

  it('should trim whitespace around comma-separated values', () => {
    expect(isChunkedTransferEncoding('gzip,  chunked ')).toBe(true);
  });

  it('should detect chunked in an array of transfer encodings', () => {
    expect(isChunkedTransferEncoding(['gzip', 'chunked'])).toBe(true);
  });
});
