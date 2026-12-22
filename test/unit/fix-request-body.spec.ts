import type { ClientRequest } from 'node:http';
import * as querystring from 'node:querystring';
import * as zlib from 'node:zlib';

import { describe, expect, it } from 'vitest';

import type { BodyParserLikeRequest } from '../../src/handlers/fix-request-body.js';
import { fixRequestBody } from '../../src/handlers/fix-request-body.js';
import { createMockRequest, createMockClientRequest } from '../test-utils.js';

const fakeProxyRequest = (): ClientRequest => {
  return createMockClientRequest('http://some-host');
};

const createRequestWithBody = (body: unknown): BodyParserLikeRequest => {
  const request = createMockRequest({
    url: '/test_path',
    body: body,
  } as BodyParserLikeRequest);

  // The mock stream is not consumed, so mark it ended to model body-parser's completed read.
  Object.defineProperty(request, 'readableEnded', { value: true });

  return request as BodyParserLikeRequest;
};

const handlerFormDataBodyData = (contentType: string, data: { [key: string]: any }) => {
  const boundary = contentType.replace(/^.*boundary=(.*)$/, '$1');
  let str = '';
  for (const [key, value] of Object.entries(data)) {
    str += `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  }
  str += `--${boundary}--\r\n`;
  return str;
};

describe('fixRequestBody', () => {
  it('should not write when body is undefined', () => {
    const proxyRequest = fakeProxyRequest();

    fixRequestBody(proxyRequest, createRequestWithBody(undefined));

    expect(proxyRequest.setHeader).not.toHaveBeenCalled();
    expect(proxyRequest.write).not.toHaveBeenCalled();
  });

  it('should not write when Content-Type is missing', () => {
    const proxyRequest = fakeProxyRequest();

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    expect(proxyRequest.setHeader).not.toHaveBeenCalled();
    expect(proxyRequest.write).not.toHaveBeenCalled();
  });

  it('should not write when Content-Type is unsupported', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/octet-stream');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    expect(proxyRequest.setHeader).not.toHaveBeenCalledWith('Content-Length', expect.anything());
    expect(proxyRequest.write).not.toHaveBeenCalled();
  });

  it('should write when body is an empty JSON object', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({}));

    expect(proxyRequest.setHeader).toHaveBeenCalled();
    expect(proxyRequest.write).toHaveBeenCalled();
  });

  it('should write when body is not empty and Content-Type is text/plain', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'text/plain; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody('some string'));

    const expectedBody = 'some string';
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should write when body is not empty and Content-Type is application/json', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should write when body is not empty and Content-Type is multipart/form-data', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BOUNDARY');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = handlerFormDataBodyData('multipart/form-data; boundary=BOUNDARY', {
      someField: 'some value',
    });

    expect(expectedBody).toMatchInlineSnapshot(`
      "--BOUNDARY
      Content-Disposition: form-data; name="someField"

      some value
      --BOUNDARY--
      "
    `);
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should write when body is not empty and Content-Type includes multipart/form-data', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BOUNDARY; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = handlerFormDataBodyData('multipart/form-data; boundary=BOUNDARY', {
      someField: 'some value',
    });

    expect(expectedBody).toMatchInlineSnapshot(`
      "--BOUNDARY
      Content-Disposition: form-data; name="someField"

      some value
      --BOUNDARY--
      "
    `);

    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should destroy the request when multipart Content-Type has no boundary', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    expect(proxyRequest.write).not.toHaveBeenCalled();
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should reject multipart field values containing CRLF', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(
      proxyRequest,
      createRequestWithBody({
        user: 'alice\r\n--BB\r\nContent-Disposition: form-data; name="role"\r\n\r\nadmin',
      }),
    );

    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should reject multipart field values containing LF only', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(
      proxyRequest,
      createRequestWithBody({
        user: 'alice\nadmin',
      }),
    );

    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should reject multipart field values containing CR only', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(
      proxyRequest,
      createRequestWithBody({
        user: 'alice\radmin',
      }),
    );

    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should reject multipart field names containing LF', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(
      proxyRequest,
      createRequestWithBody({
        'bad\nname': 'alice',
      }),
    );

    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should reject multipart field values containing the active boundary delimiter', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(
      proxyRequest,
      createRequestWithBody({
        user: '--BB',
      }),
    );

    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
  });

  it('should escape quotes in multipart field names', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'multipart/form-data; boundary=BB');

    fixRequestBody(proxyRequest, createRequestWithBody({ 'field"name': 'value' }));

    expect(proxyRequest.write).toHaveBeenCalledWith(
      '--BB\r\nContent-Disposition: form-data; name="field\\"name"\r\n\r\nvalue\r\n--BB--\r\n',
    );
  });

  it('should write when body is not empty and Content-Type ends with +json', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/merge-patch+json; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));
    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should write when body is not empty and Content-Type is application/x-www-form-urlencoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/x-www-form-urlencoded');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = querystring.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should write when body is not empty and Content-Type includes application/x-www-form-urlencoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/x-www-form-urlencoded; charset=UTF-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = querystring.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should parse json and call write() once with incorrect content-type application/x-www-form-urlencoded+json', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/x-www-form-urlencoded+json');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledTimes(1);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should not fixRequestBody() before the request stream ends', () => {
    const proxyRequest = fakeProxyRequest();
    const request = {
      body: {},
      readableLength: 0,
      readableEnded: false,
    } as BodyParserLikeRequest;

    proxyRequest.setHeader('content-type', 'application/x-www-form-urlencoded');

    fixRequestBody(proxyRequest, request);

    expect(proxyRequest.setHeader).not.toHaveBeenCalledWith('Content-Length', expect.anything());
    expect(proxyRequest.write).toHaveBeenCalledTimes(0);
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(0);
  });

  it('should re-encode body when the source was encoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');
    proxyRequest.setHeader('content-encoding', 'gzip');

    const data = { someField: 'some value' };
    fixRequestBody(proxyRequest, createRequestWithBody(data));

    const expectedBody = zlib.gzipSync(JSON.stringify(data));
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should re-encode body when the source was Brotli encoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');
    proxyRequest.setHeader('content-encoding', 'br');

    const data = { someField: 'some value' };
    fixRequestBody(proxyRequest, createRequestWithBody(data));

    const expectedBody = zlib.brotliCompressSync(JSON.stringify(data));
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should re-encode body when the source was deflate encoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');
    proxyRequest.setHeader('content-encoding', 'deflate');

    const data = { someField: 'some value' };
    fixRequestBody(proxyRequest, createRequestWithBody(data));

    const expectedBody = zlib.deflateSync(JSON.stringify(data));
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should re-encode body when the source was zstd encoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');
    proxyRequest.setHeader('content-encoding', 'zstd');

    const data = { someField: 'some value' };
    fixRequestBody(proxyRequest, createRequestWithBody(data));

    const expectedBody = zlib.zstdCompressSync(JSON.stringify(data));
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should destroy the proxy request with an Error when body serialization throws a string', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'application/json; charset=utf-8');

    const requestBody = {
      toJSON() {
        throw 'serialization failed';
      },
    };

    fixRequestBody(proxyRequest, createRequestWithBody(requestBody));

    expect(proxyRequest.write).not.toHaveBeenCalled();
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
    expect(proxyRequest.destroy).toHaveBeenCalledWith(expect.any(Error));
    expect(proxyRequest.destroy).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'serialization failed' }),
    );
  });

  it('should match Content-Type case-insensitively for application/json', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Application/JSON; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should match Content-Type case-insensitively for +json media types', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Application/Merge-Patch+JSON; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should match Content-Type case-insensitively for application/x-www-form-urlencoded', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Application/X-WWW-Form-Urlencoded; charset=UTF-8');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = querystring.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should match Content-Type case-insensitively for multipart/form-data while preserving boundary casing', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Multipart/Form-Data; boundary=MixedCaseBoundary');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = handlerFormDataBodyData(
      'multipart/form-data; boundary=MixedCaseBoundary',
      {
        someField: 'some value',
      },
    );
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should match Content-Type case-insensitively for text/plain', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Text/Plain; charset=utf-8');

    fixRequestBody(proxyRequest, createRequestWithBody('some string'));

    const expectedBody = 'some string';
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should not misclassify multipart/form-data when boundary contains +json', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Multipart/Form-Data; boundary=Some+JSON');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = handlerFormDataBodyData('multipart/form-data; boundary=Some+JSON', {
      someField: 'some value',
    });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should handle array Content-Type headers', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', ['Application/JSON']);

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    const expectedBody = JSON.stringify({ someField: 'some value' });
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('Content-Length', expectedBody.length);
    expect(proxyRequest.write).toHaveBeenCalledWith(expectedBody);
  });

  it('should destroy the proxy request when Content-Type header is a non-string value', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 123);

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    expect(proxyRequest.write).not.toHaveBeenCalled();
    expect(proxyRequest.destroy).toHaveBeenCalledTimes(1);
    expect(proxyRequest.destroy).toHaveBeenCalledWith(expect.any(Error));
  });

  it('should not match unsupported media types by substring', () => {
    const proxyRequest = fakeProxyRequest();
    proxyRequest.setHeader('content-type', 'Application/JSON-Seq');

    fixRequestBody(proxyRequest, createRequestWithBody({ someField: 'some value' }));

    expect(proxyRequest.setHeader).not.toHaveBeenCalledWith('Content-Length', expect.anything());
    expect(proxyRequest.write).not.toHaveBeenCalled();
    expect(proxyRequest.destroy).not.toHaveBeenCalled();
  });
});
