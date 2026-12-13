import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

async function bootstrap(): Promise<void> {
  const logger = new Logger('VideoWorker');

  // An application context only: no HTTP adapter is created, so the worker
  // cannot accidentally serve requests (TD-07). BullMQ's blocking connections
  // keep the process alive.
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn', 'log'],
  });

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      void app.close().then(() => {
        logger.log(`Video worker stopped on ${signal}`);
        process.exit(0);
      });
    });
  }

  logger.log('Video worker started — consuming the video-processing queue');
}

void bootstrap();
