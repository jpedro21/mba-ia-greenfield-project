import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import redisConfig from '../../config/redis.config';
import storageConfig from '../../config/storage.config';
import {
  STALE_UPLOAD_SWEEP_JOB,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESSING_QUEUE_EVENTS,
} from '../../queue/queue.constants';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { isolateQueuePrefix } from '../../test/queue-prefix';
import { User } from '../../users/entities/user.entity';
import { UploadPart } from '../upload-part.entity';
import { UploadSession, UploadSessionStatus } from '../upload-session.entity';
import { Video, VideoStatus } from '../video.entity';
import { VideosModule } from '../videos.module';
import { VideosService } from '../videos.service';
import { STALE_UPLOAD_FAILURE_REASON } from './processing.constants';
import { VideosProcessingModule } from './processing.module';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';
const COMPLETION_TIMEOUT_MS = 60_000;
const PAST_DEADLINE = new Date('2020-01-01T00:00:00.000Z');

/**
 * The sweep through the real pipeline: the job is published on the queue, the
 * worker dispatches it to the sweeper (TD-13), and the abandoned upload ends
 * aborted in storage with its draft failed.
 */
describe('Stale-upload sweep pipeline (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let storageService: StorageService;
  let queue: Queue;
  let queueEvents: QueueEvents;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let sessionRepository: Repository<UploadSession>;
  let restoreQueuePrefix: () => void;

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;
    restoreQueuePrefix = isolateQueuePrefix('sweep-pipeline');

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [redisConfig, storageConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video, UploadSession, UploadPart]),
        StorageModule,
        QueueModule,
        VideosModule,
        VideosProcessingModule,
      ],
    }).compile();

    await moduleRef.init();

    dataSource = moduleRef.get(DataSource);
    videosService = moduleRef.get(VideosService);
    storageService = moduleRef.get(StorageService);
    queue = moduleRef.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    queueEvents = moduleRef.get<QueueEvents>(VIDEO_PROCESSING_QUEUE_EVENTS);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    sessionRepository = dataSource.getRepository(UploadSession);

    await queueEvents.waitUntilReady();
  });

  afterAll(async () => {
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
    restoreQueuePrefix();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.drain();
  });

  let counter = 0;

  async function createOwner(): Promise<{ userId: string; channelId: string }> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `sweep_pipeline_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Sweep Pipeline ${suffix}`,
        nickname: `sweepipeline${suffix}`,
        user_id: user.id,
      }),
    );

    return { userId: user.id, channelId: channel.id };
  }

  it(
    'aborts an abandoned upload and fails its draft, leaving no multipart behind',
    async () => {
      const owner = await createOwner();

      // A pre-registered draft whose upload session deadline has passed.
      const draft = await videosService.createDraftUpload(
        { original_filename: 'abandoned.mp4', size_bytes: 1024 * 1024 },
        owner.userId,
      );
      const video = await videoRepository.findOneByOrFail({
        public_id: draft.public_id,
      });
      const session = await sessionRepository.findOneByOrFail({
        video_id: video.id,
      });

      await sessionRepository.update(
        { id: session.id },
        { expires_at: PAST_DEADLINE },
      );

      // Publish the scheduled sweep exactly as the registered scheduler does.
      const job: Job = await queue.add(STALE_UPLOAD_SWEEP_JOB, {});
      const state = await job.getState();

      if (state !== 'completed' && state !== 'failed') {
        await job.waitUntilFinished(queueEvents, COMPLETION_TIMEOUT_MS);
      }

      expect(await job.getState()).toBe('completed');

      const sweptSession = await sessionRepository.findOneByOrFail({
        id: session.id,
      });
      const sweptVideo = await videoRepository.findOneByOrFail({
        id: video.id,
      });

      expect(sweptSession.status).toBe(UploadSessionStatus.Expired);
      expect(sweptVideo.status).toBe(VideoStatus.Failed);
      expect(sweptVideo.failure_reason).toBe(STALE_UPLOAD_FAILURE_REASON);

      // No multipart remains behind in storage.
      await expect(
        storageService.listParts(session.object_key, session.upload_id),
      ).rejects.toMatchObject({ errorCode: 'STORAGE_UNAVAILABLE' });
    },
    COMPLETION_TIMEOUT_MS + 30_000,
  );
});
