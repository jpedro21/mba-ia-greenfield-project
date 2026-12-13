import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository } from 'typeorm';
import { StorageService } from '../../storage/storage.service';
import { StorageUnavailableException } from '../../storage/storage.exceptions';
import { UploadSession, UploadSessionStatus } from '../upload-session.entity';
import { Video, VideoStatus } from '../video.entity';
import { STALE_UPLOAD_FAILURE_REASON } from './processing.constants';

export interface SweepResult {
  expiredSessions: number;
  skippedSessions: number;
}

/**
 * Reconciles abandoned uploads: aborts their multipart uploads in storage, expires
 * their sessions, and fails the abandoned draft (TD-12, TD-13).
 *
 * This is a service rather than its own `@Processor` on purpose: `@nestjs/bullmq`
 * creates one BullMQ Worker per processor class, so two `@Processor` classes on
 * the same queue would be two competing consumers and a sweep job could be
 * consumed by the video worker and complete without sweeping. TD-13's own design
 * is that the worker's existing processor handles the scheduled job, so
 * `VideoProcessor` dispatches the sweep to this class.
 */
@Injectable()
export class UploadSweeper {
  private readonly logger = new Logger(UploadSweeper.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    @InjectRepository(UploadSession)
    private readonly uploadSessionRepository: Repository<UploadSession>,
  ) {}

  async sweep(): Promise<SweepResult> {
    const due = await this.uploadSessionRepository.find({
      where: {
        status: UploadSessionStatus.Uploading,
        expires_at: LessThan(new Date()),
      },
    });

    let expiredSessions = 0;
    let skippedSessions = 0;

    for (const session of due) {
      try {
        // Storage first: only once the parts are genuinely reclaimed is the
        // session safe to expire. A storage outage leaves it for the next sweep
        // rather than leaking the parts.
        await this.storageService.abortMultipartUpload(
          session.object_key,
          session.upload_id,
        );
      } catch (error) {
        skippedSessions++;
        this.logger.warn(
          `Skipping upload session ${session.id}: ${
            error instanceof StorageUnavailableException
              ? 'object storage is unavailable'
              : 'abort failed'
          }`,
        );
        continue;
      }

      await this.dataSource.transaction(async (manager) => {
        await manager.update(
          UploadSession,
          { id: session.id },
          { status: UploadSessionStatus.Expired },
        );
        // Only the abandoned draft is failed; a video that already moved past
        // draft is never touched by the sweep.
        await manager.update(
          Video,
          { id: session.video_id, status: VideoStatus.Draft },
          {
            status: VideoStatus.Failed,
            failure_reason: STALE_UPLOAD_FAILURE_REASON,
          },
        );
      });

      expiredSessions++;
    }

    return { expiredSessions, skippedSessions };
  }
}
