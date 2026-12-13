import { Module } from '@nestjs/common';
import { AppConfigModule } from '../config/config.module';
import { DatabaseModule } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { VideosProcessingModule } from '../videos/processing/processing.module';

/**
 * The worker's restricted graph (TD-07): configuration, database, storage,
 * the queue registration, and the processors — no HTTP controllers, no global
 * guards, no mail, no throttler, no Swagger, and so nothing that can fail for
 * reasons unrelated to video processing.
 */
@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    StorageModule,
    QueueModule,
    VideosProcessingModule,
  ],
})
export class WorkerModule {}
