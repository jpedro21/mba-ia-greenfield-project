import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import type { QueueEvents } from 'bullmq';
import { VIDEO_PROCESSING_QUEUE_EVENTS } from './queue.constants';

/**
 * A `QueueEvents` created by a factory provider is not owned by
 * `@nestjs/bullmq`, so nothing would close its Redis connection on shutdown —
 * an open handle that keeps Jest (and the process) alive. This provider exists
 * only to close it.
 */
@Injectable()
export class QueueEventsLifecycle implements OnModuleDestroy {
  constructor(
    @Inject(VIDEO_PROCESSING_QUEUE_EVENTS)
    private readonly queueEvents: QueueEvents,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.queueEvents.close();
  }
}
