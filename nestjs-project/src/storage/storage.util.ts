/** ETags are compared quote-insensitively — storage returns them quoted. */
export function normalizeEtag(etag: string): string {
  return etag.replace(/^"(.+)"$/, '$1');
}

/** True when storage reported the object or upload as absent. */
export function isNotFoundError(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';

  if (name === 'NotFound' || name === 'NoSuchKey' || name === 'NoSuchUpload') {
    return true;
  }

  return (
    (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
      ?.httpStatusCode === 404
  );
}
