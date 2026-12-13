export const S3_ENDPOINT_DEFAULTS = {
  INTERNAL: 'http://storage:9000',
  PUBLIC: 'http://localhost:9000',
} as const;

export const S3_CREDENTIAL_DEFAULTS = {
  ACCESS_KEY: 'streamtube',
  SECRET_KEY: 'streamtube',
} as const;

export const S3_BUCKET_DEFAULT = 'streamtube-videos';
export const S3_REGION_DEFAULT = 'us-east-1';

/** Prefix every video object lives under (TD-02 key layout). */
export const OBJECT_KEY_NAMESPACE = 'videos';

/** Lifetime of a presigned URL — short by design, re-minted on use (TD-09). */
export const SIGNED_URL_TTL_SECONDS = 3600;

/**
 * Reclaims orphaned parts without waiting for the sweep (TD-02). Note this
 * MinIO-family runtime rejects `AbortIncompleteMultipartUpload` in a lifecycle
 * rule, so the bootstrap treats it as best-effort and the stale-upload sweeper
 * (TD-13) remains the mechanism that actually reclaims abandoned uploads.
 */
export const ABORT_INCOMPLETE_MULTIPART_RULE_ID = 'abort-incomplete-multipart';
export const ABORT_INCOMPLETE_MULTIPART_DAYS = 7;
