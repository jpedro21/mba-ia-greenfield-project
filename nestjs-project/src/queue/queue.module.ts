import { Module } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { QueueEvents } from 'bullmq';
import redisConfig from '../config/redis.config';
import {
  JOB_BACKOFF_BASE_DELAY_MS,
  JOB_DEFAULT_ATTEMPTS,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESSING_QUEUE_EVENTS,
} from './queue.constants';
import { QueueEventsLifecycle } from './queue-events-lifecycle.service';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [redisConfig.KEY],
      useFactory: (config: ConfigType<typeof redisConfig>) => ({
        connection: {
          host: config.host,
          port: config.port,
          // Required for BullMQ workers, which hold blocking connections.
          maxRetriesPerRequest: null,
        },
        // Shared with every queue and worker this module builds.
        prefix: config.prefix,
      }),
    }),
    BullModule.registerQueue({
      name: VIDEO_PROCESSING_QUEUE,
      defaultJobOptions: {
        attempts: JOB_DEFAULT_ATTEMPTS,
        backoff: { type: 'exponential', delay: JOB_BACKOFF_BASE_DELAY_MS },
      },
    }),
  ],
  providers: [
    {
      provide: VIDEO_PROCESSING_QUEUE_EVENTS,
      inject: [redisConfig.KEY],
      useFactory: (config: ConfigType<typeof redisConfig>) =>
        new QueueEvents(VIDEO_PROCESSING_QUEUE, {
          connection: {
            host: config.host,
            port: config.port,
            maxRetriesPerRequest: null,
          },
          // Must match the queues, or this listener watches the wrong keyspace
          // and `waitUntilFinished` never sees the job's events.
          prefix: config.prefix,
        }),
    },
    QueueEventsLifecycle,
  ],
  exports: [BullModule, VIDEO_PROCESSING_QUEUE_EVENTS],
})
export class QueueModule {}
