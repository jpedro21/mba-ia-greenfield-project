/**
 * BullMQ namespaces its Redis keys, and the default namespace is shared with
 * the always-on `video-worker` container (TD-03). A suite that publishes a job
 * and asserts on its outcome would then race that container: whichever worker
 * claims the job first decides the result, and because the suites run against
 * the same database the container writes to the very rows under assertion.
 *
 * A suite that needs a deterministic outcome gives itself a private namespace
 * instead of depending on which worker wins.
 */
const TEST_QUEUE_PREFIX_ROOT = 'streamtube-test';

/**
 * Points `QUEUE_PREFIX` at a suite-private namespace and returns a function
 * that puts the previous value back. Call it at the top of `beforeAll` — before
 * any module reading `redisConfig` is compiled — and call the returned
 * function in `afterAll` once the modules are closed.
 */
export function isolateQueuePrefix(suiteSlug: string): () => void {
  const previous = process.env.QUEUE_PREFIX;

  process.env.QUEUE_PREFIX = `${TEST_QUEUE_PREFIX_ROOT}-${suiteSlug}`;

  return () => {
    if (previous === undefined) {
      delete process.env.QUEUE_PREFIX;

      return;
    }

    process.env.QUEUE_PREFIX = previous;
  };
}
