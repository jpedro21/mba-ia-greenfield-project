/** The single queue this phase owns, carrying both job kinds (TD-03, TD-13). */
export const VIDEO_PROCESSING_QUEUE = 'video-processing';

/** Job published by upload completion once the multipart is finalized (TD-06). */
export const VIDEO_PROCESSING_JOB = 'process-video';

/** Scheduler id registered on the queue (TD-13). */
export const STALE_UPLOAD_SWEEP_SCHEDULER_ID = 'stale-upload-sweep';

/** Job name the scheduler fires; the sweeper processor matches on it (TD-13). */
export const STALE_UPLOAD_SWEEP_JOB = 'sweep-stale-uploads';

/** Retry policy: three attempts, exponential backoff (TD-12). */
export const JOB_DEFAULT_ATTEMPTS = 3;

/**
 * Base delay for the exponential backoff. BullMQ computes
 * `delay * 2^(attemptsMade - 1)`, so a missing `delay` leaves the retry
 * unscheduled in practice — verified against Redis, which held the retry in the
 * delayed set with a timestamp ~2.3e15 ms in the future, i.e. a video that fails
 * would sit in `processing` forever instead of reaching TD-12's `failed`.
 */
export const JOB_BACKOFF_BASE_DELAY_MS = 1000;

/** DI token for the `QueueEvents` instance consumers await jobs with (TD-14). */
export const VIDEO_PROCESSING_QUEUE_EVENTS = 'VIDEO_PROCESSING_QUEUE_EVENTS';
