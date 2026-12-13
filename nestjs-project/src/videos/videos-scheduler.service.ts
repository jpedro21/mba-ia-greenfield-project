import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  STALE_UPLOAD_SWEEP_JOB,
  STALE_UPLOAD_SWEEP_SCHEDULER_ID,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import type { StaleUploadSweepJobData } from '../queue/queue.types';
import { SWEEP_INTERVAL_MS } from './processing/processing.constants';

/**
 * Registers the repeatable sweep on the queue (TD-13). `upsertJobScheduler`
 * is idempotent and Redis-coordinated, so every API instance may register it
 * without a lock and the sweep still fires once per interval.
 */
@Injectable()
export class StaleUploadSweepScheduler implements OnModuleInit {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<StaleUploadSweepJobData>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      STALE_UPLOAD_SWEEP_SCHEDULER_ID,
      { every: SWEEP_INTERVAL_MS },
      { name: STALE_UPLOAD_SWEEP_JOB, data: {} },
    );
  }
}
