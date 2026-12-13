import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { Processor, WorkerHost, getQueueToken } from '@nestjs/bullmq';
import type { Queue, QueueEvents } from 'bullmq';
import redisConfig from '../config/redis.config';
import { QueueModule } from './queue.module';
import {
  JOB_BACKOFF_BASE_DELAY_MS,
  JOB_DEFAULT_ATTEMPTS,
  VIDEO_PROCESSING_JOB,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESSING_QUEUE_EVENTS,
} from './queue.constants';
import { isolateQueuePrefix } from '../test/queue-prefix';

/** Stand-in consumer: proves the queue round-trip without pulling in TD-13 logic. */
@Processor(VIDEO_PROCESSING_QUEUE)
class EmptyJobConsumer extends WorkerHost {
  process(): Promise<void> {
    return Promise.resolve();
  }
}

const COMPLETION_TIMEOUT_MS = 15_000;

describe('Queue registration (integration)', () => {
  let moduleRef: TestingModule;
  let queue: Queue;
  let queueEvents: QueueEvents;
  let restoreQueuePrefix: () => void;

  beforeAll(async () => {
    restoreQueuePrefix = isolateQueuePrefix('queue');

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [redisConfig] }),
        QueueModule,
      ],
      providers: [EmptyJobConsumer],
    }).compile();

    await moduleRef.init();

    queue = moduleRef.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    queueEvents = moduleRef.get<QueueEvents>(VIDEO_PROCESSING_QUEUE_EVENTS);

    // Subscribe before awaiting anything, so an already-finished job's event is
    // not missed (TD-14).
    await queueEvents.waitUntilReady();
  });

  afterAll(async () => {
    await moduleRef.close();
    restoreQueuePrefix();
  });

  it('applies attempts: 3 with exponential backoff to jobs by default', async () => {
    const job = await queue.add(VIDEO_PROCESSING_JOB, {});

    expect(job.opts.attempts).toBe(JOB_DEFAULT_ATTEMPTS);
    expect(job.opts.backoff).toEqual({
      type: 'exponential',
      delay: JOB_BACKOFF_BASE_DELAY_MS,
    });
  });

  it('connects to the Compose Redis and completes an empty job awaited with waitUntilFinished', async () => {
    const job = await queue.add(VIDEO_PROCESSING_JOB, {
      videoId: 'queue-integration-video',
    });

    const finished = job.waitUntilFinished(queueEvents, COMPLETION_TIMEOUT_MS);
    const result: unknown = await finished;

    // A worker returning nothing records `null` as the return value.
    expect(result ?? null).toBeNull();
    expect(await job.isCompleted()).toBe(true);
  });

  it('exposes a QueueEvents handle that is ready before awaiting', () => {
    expect(typeof queueEvents.close).toBe('function');
  });

  it('reports the registered queue name', () => {
    expect(queue.name).toBe(VIDEO_PROCESSING_QUEUE);
  });
});
