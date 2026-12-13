/** Declared upload ceiling — 10 GB (TD-04). */
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024 * 1024;

/**
 * 64 MiB parts yield ~160 parts for a 10 GB upload: well inside the 5 MiB floor
 * and the 10,000-part ceiling, and fine-grained enough to resume well (TD-04).
 */
export const PART_SIZE_BYTES = 64 * 1024 * 1024;

export const MIN_PART_NUMBER = 1;
export const MAX_PART_NUMBER = 10_000;

/** Deadline after which an unfinished session is reconciled by the sweep (TD-13). */
export const UPLOAD_SESSION_TTL_HOURS = 24;

export const MAX_ORIGINAL_FILENAME_LENGTH = 255;
export const MAX_MIME_TYPE_LENGTH = 255;

/** Playback dispositions — one operation serves both streaming and download (TD-09). */
export const PLAYBACK_DISPOSITIONS = ['inline', 'attachment'] as const;
