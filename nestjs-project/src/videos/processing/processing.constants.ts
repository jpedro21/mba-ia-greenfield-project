/** Prefix of the worker's per-job temporary directory. */
export const TEMP_SOURCE_DIRECTORY_PREFIX = 'streamtube-source-';

/** Prefix of the temporary directory holding an extracted frame. */
export const TEMP_THUMBNAIL_DIRECTORY_PREFIX = 'streamtube-thumbnail-';

export const FFMPEG_BINARY = 'ffmpeg';
export const FFPROBE_BINARY = 'ffprobe';

/** JPEG frame written as the thumbnail object. */
export const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';
export const THUMBNAIL_FILENAME = 'thumbnail.jpg';

/**
 * Frame offset used when the caller does not supply one. The processor passes
 * `min(1, duration / 2)` so a clip shorter than a second still yields a frame.
 */
export const DEFAULT_THUMBNAIL_OFFSET_SECONDS = 0;

/** Number of characters of a binary's stderr stored as `failure_reason`. */
export const FAILURE_REASON_MAX_LENGTH = 1024;

/** Cadence of the stale-upload reconciliation sweep (TD-13). */
export const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** `failure_reason` recorded on the abandoned draft the sweep fails (TD-12). */
export const STALE_UPLOAD_FAILURE_REASON = 'Upload session expired';
