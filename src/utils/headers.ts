export function isChunkedTransferEncoding(
  transferEncoding: string | number | string[] | undefined,
): boolean {
  return (
    transferEncoding
      ?.toString()
      .split(',')
      .some((encoding) => encoding.trim().toLowerCase() === 'chunked') ?? false
  );
}
