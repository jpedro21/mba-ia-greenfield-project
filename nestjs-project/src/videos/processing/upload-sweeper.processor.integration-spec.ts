import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import redisConfig from '../../config/redis.config';
import storageConfig from '../../config/storage.config';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { isolateQueuePrefix } from '../../test/queue-prefix';
import { User } from '../../users/entities/user.entity';
import { generatePublicId } from '../public-id.util';
import { UploadPart } from '../upload-part.entity';
import { UploadSession, UploadSessionStatus } from '../upload-session.entity';
import { Video, VideoStatus } from '../video.entity';
import { VideosProcessingModule } from './processing.module';
import { STALE_UPLOAD_FAILURE_REASON } from './processing.constants';
import { UploadSweeper } from './upload-sweeper.processor';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';
const PAST_DEADLINE = new Date('2020-01-01T00:00:00.000Z');

describe('UploadSweeper (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let storageService: StorageService;
  let sweeper: UploadSweeper;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let sessionRepository: Repository<UploadSession>;
  let restoreQueuePrefix: () => void;

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;
    restoreQueuePrefix = isolateQueuePrefix('upload-sweeper');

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
        VideosProcessingModule,
      ],
    }).compile();

    await moduleRef.init();

    dataSource = moduleRef.get(DataSource);
    storageService = moduleRef.get(StorageService);
    sweeper = moduleRef.get(UploadSweeper);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    sessionRepository = dataSource.getRepository(UploadSession);
  });

  afterAll(async () => {
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
    restoreQueuePrefix();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;

  /** An abandoned upload: a real open multipart whose deadline already passed. */
  async function createAbandonedUpload(): Promise<{
    video: Video;
    session: UploadSession;
  }> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `sweeper_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Sweeper Owner ${suffix}`,
        nickname: `sweeperowner${suffix}`,
        user_id: user.id,
      }),
    );
    const publicId = generatePublicId();
    const sourceKey = `videos/${channel.id}/${publicId}/source.mp4`;
    const video = await videoRepository.save(
      videoRepository.create({
        public_id: publicId,
        channel_id: channel.id,
        original_filename: 'abandoned.mp4',
        source_key: sourceKey,
        status: VideoStatus.Draft,
      }),
    );
    const uploadId = await storageService.createMultipartUpload(sourceKey);
    const session = await sessionRepository.save(
      sessionRepository.create({
        video_id: video.id,
        upload_id: uploadId,
        object_key: sourceKey,
        part_size: 67108864,
        status: UploadSessionStatus.Uploading,
        expires_at: PAST_DEADLINE,
      }),
    );

    return { video, session };
  }

  it('aborts the multipart of a past-deadline session and fails its draft', async () => {
    const { video, session } = await createAbandonedUpload();

    const result = await sweeper.sweep();

    expect(result.expiredSessions).toBe(1);

    const sweptSession = await sessionRepository.findOneByOrFail({
      id: session.id,
    });
    const sweptVideo = await videoRepository.findOneByOrFail({
      id: video.id,
    });

    expect(sweptSession.status).toBe(UploadSessionStatus.Expired);
    expect(sweptVideo.status).toBe(VideoStatus.Failed);
    expect(sweptVideo.failure_reason).toBe(STALE_UPLOAD_FAILURE_REASON);

    // The multipart is genuinely gone from storage, not merely marked expired.
    await expect(
      storageService.listParts(session.object_key, session.upload_id),
    ).rejects.toMatchObject({ errorCode: 'STORAGE_UNAVAILABLE' });
  });

  it('leaves a session that is not past its deadline untouched', async () => {
    const { video, session } = await createAbandonedUpload();

    await sessionRepository.update(
      { id: session.id },
      { expires_at: new Date(Date.now() + 60 * 60 * 1000) },
    );

    const result = await sweeper.sweep();

    expect(result.expiredSessions).toBe(0);

    const untouched = await sessionRepository.findOneByOrFail({
      id: session.id,
    });
    const untouchedVideo = await videoRepository.findOneByOrFail({
      id: video.id,
    });

    expect(untouched.status).toBe(UploadSessionStatus.Uploading);
    expect(untouchedVideo.status).toBe(VideoStatus.Draft);

    await storageService.abortMultipartUpload(
      session.object_key,
      session.upload_id,
    );
  });

  it('never touches a completed upload even when its deadline has passed', async () => {
    const { video, session } = await createAbandonedUpload();

    await sessionRepository.update(
      { id: session.id },
      {
        status: UploadSessionStatus.Completed,
        expires_at: PAST_DEADLINE,
      },
    );
    await videoRepository.update(
      { id: video.id },
      { status: VideoStatus.Processing },
    );

    const result = await sweeper.sweep();

    expect(result.expiredSessions).toBe(0);

    const untouched = await sessionRepository.findOneByOrFail({
      id: session.id,
    });
    const untouchedVideo = await videoRepository.findOneByOrFail({
      id: video.id,
    });

    expect(untouched.status).toBe(UploadSessionStatus.Completed);
    expect(untouchedVideo.status).toBe(VideoStatus.Processing);

    await storageService.abortMultipartUpload(
      session.object_key,
      session.upload_id,
    );
  });
});
