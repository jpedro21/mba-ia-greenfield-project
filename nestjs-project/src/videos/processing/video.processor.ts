import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { Repository } from 'typeorm';
import {
  STALE_UPLOAD_SWEEP_JOB,
  VIDEO_PROCESSING_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../../queue/queue.constants';
import type { VideoProcessingJobData } from '../../queue/queue.types';
import { Video, VideoStatus } from '../video.entity';
import { FfprobeService } from './ffprobe.service';
import { FAILURE_REASON_MAX_LENGTH } from './processing.constants';
import {
  SourceFetcherService,
  type FetchedSource,
} from './source-fetcher.service';
import { ThumbnailService } from './thumbnail.service';
import { UploadSweeper } from './upload-sweeper.processor';

const THUMBNAIL_MAX_OFFSET_SECONDS = 1;

/**
 * The worker's single consumer for the `video-processing` queue. It also handles
 * the scheduled sweep job, which is TD-13's own design ("let the worker's
 * existing processor handle it") and the only way to keep one BullMQ Worker per
 * queue — `@nestjs/bullmq` creates a Worker per processor class, so a second
 * `@Processor` on this queue would compete for the same jobs.
 */
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly sourceFetcher: SourceFetcherService,
    private readonly ffprobeService: FfprobeService,
    private readonly thumbnailService: ThumbnailService,
    private readonly uploadSweeper: UploadSweeper,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case VIDEO_PROCESSING_JOB:
        await this.processVideo(job as Job<VideoProcessingJobData>);
        return;
      case STALE_UPLOAD_SWEEP_JOB:
        await this.uploadSweeper.sweep();
        return;
      default:
        throw new Error(
          `Unsupported job "${job.name}" on queue ${VIDEO_PROCESSING_QUEUE}`,
        );
    }
  }

  private async processVideo(job: Job<VideoProcessingJobData>): Promise<void> {
    const { videoId, publicId, sourceKey, channelId } = job.data;
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });

    if (!video) throw new Error(`Video ${videoId} no longer exists`);

    // Delivery is at-least-once, so a repeat for a terminal video is a no-op
    // (TD-03, TD-12).
    if (
      video.status === VideoStatus.Ready ||
      video.status === VideoStatus.Failed
    ) {
      return;
    }

    let source: FetchedSource | undefined;

    // The fetch is part of the guarded work: a storage outage or a missing
    // object has to reach the failure policy too, or the video would sit in
    // `processing` forever instead of reaching a terminal state (TD-12).
    try {
      source = await this.sourceFetcher.fetchToTempFile(sourceKey);
      const metadata = await this.ffprobeService.extractMetadata(source.path);
      const thumbnailKey = await this.thumbnailService.generateThumbnail(
        source.path,
        channelId,
        publicId,
        thumbnailOffset(metadata.duration_seconds),
      );

      await this.videoRepository.update(
        { id: videoId },
        {
          status: VideoStatus.Ready,
          duration_seconds: metadata.duration_seconds,
          width: metadata.width,
          height: metadata.height,
          video_codec: metadata.video_codec,
          audio_codec: metadata.audio_codec,
          thumbnail_key: thumbnailKey,
          failure_reason: null,
          processed_at: new Date(),
        },
      );
    } catch (error) {
      await this.recordFailure(job, videoId, error);
      throw error;
    } finally {
      if (source) await source.cleanup();
    }
  }

  private async recordFailure(
    job: Job,
    videoId: string,
    error: unknown,
  ): Promise<void> {
    const reason = describeFailure(error);
    const attempts = job.opts.attempts ?? 1;

    // BullMQ increments `attemptsMade` only after `moveToFailed`, so during this
    // attempt it excludes the attempt being run: `attemptsMade + 1 >= attempts`
    // identifies the last one, and a failure below that is still recoverable.
    if (job.attemptsMade + 1 < attempts) {
      this.logger.warn(
        `Attempt ${job.attemptsMade + 1} of ${attempts} failed for video ${videoId}: ${reason}`,
      );

      return;
    }

    await this.videoRepository.update(
      { id: videoId },
      { status: VideoStatus.Failed, failure_reason: reason },
    );
    this.logger.error(
      `Video ${videoId} failed permanently after ${attempts} attempts: ${reason}`,
    );
  }
}

function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  return message.slice(0, FAILURE_REASON_MAX_LENGTH);
}

/** Seeks just far enough in to avoid a fade-in, but never past a short clip. */
function thumbnailOffset(durationSeconds: number): number {
  return Math.min(
    THUMBNAIL_MAX_OFFSET_SECONDS,
    Math.max(0, durationSeconds / 2),
  );
}
