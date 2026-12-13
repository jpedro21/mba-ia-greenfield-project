import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { UploadPart } from './upload-part.entity';
import { UploadSession } from './upload-session.entity';
import { Video } from './video.entity';
import { VideosController } from './videos.controller';
import { StaleUploadSweepScheduler } from './videos-scheduler.service';
import { VideosService } from './videos.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Video, UploadSession, UploadPart]),
    ChannelsModule,
    StorageModule,
    QueueModule,
  ],
  controllers: [VideosController],
  providers: [VideosService, StaleUploadSweepScheduler],
  exports: [TypeOrmModule, VideosService],
})
export class VideosModule {}
