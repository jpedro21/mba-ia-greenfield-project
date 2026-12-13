import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { User } from '../../users/entities/user.entity';
import { UploadPart } from '../upload-part.entity';
import { UploadSession } from '../upload-session.entity';
import { Video } from '../video.entity';
import { FfprobeService } from './ffprobe.service';
import { SourceFetcherService } from './source-fetcher.service';
import { ThumbnailService } from './thumbnail.service';
import { UploadSweeper } from './upload-sweeper.processor';
import { VideoProcessor } from './video.processor';

/**
 * The processing half of the videos domain: everything the worker needs and
 * nothing the API owns. Deliberately excludes `VideosModule`, which carries the
 * HTTP controller (TD-07).
 *
 * `Channel` and `User` are registered although the worker never queries them:
 * TypeORM builds metadata for the transitive closure of every declared
 * relation, and `Video.channel` / `Channel.user` are part of it. Omitting them
 * makes the worker fail to boot with
 * `EntityMetadataBuilder.computeInverseProperties`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Channel,
      Video,
      UploadSession,
      UploadPart,
    ]),
    StorageModule,
    QueueModule,
  ],
  providers: [
    SourceFetcherService,
    FfprobeService,
    ThumbnailService,
    UploadSweeper,
    VideoProcessor,
  ],
  exports: [TypeOrmModule, UploadSweeper, VideoProcessor],
})
export class VideosProcessingModule {}
