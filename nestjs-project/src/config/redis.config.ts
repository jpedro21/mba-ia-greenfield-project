import { registerAs } from '@nestjs/config';

export default registerAs('redis', () => ({
  host: process.env.REDIS_HOST ?? 'redis',
  port: parseInt(process.env.REDIS_PORT ?? '6379', 10),
  // BullMQ's Redis key namespace (TD-03). Every queue, worker and QueueEvents
  // instance sharing a queue must agree on it. It is configurable so a test
  // suite can work in a private namespace: the always-on `video-worker`
  // container otherwise consumes the jobs a suite publishes — and, because the
  // suites run against the same database, mutates the very rows under
  // assertion.
  prefix: process.env.QUEUE_PREFIX ?? 'bull',
}));
