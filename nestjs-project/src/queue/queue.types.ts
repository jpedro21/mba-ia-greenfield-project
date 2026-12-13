/** Payload of the `process-video` job (TD-06, TD-07). */
export interface VideoProcessingJobData {
  videoId: string;
  publicId: string;
  sourceKey: string;
  channelId: string;
}

/** The scheduled sweep carries no payload — it reconciles from the database. */
export type StaleUploadSweepJobData = Record<string, never>;
