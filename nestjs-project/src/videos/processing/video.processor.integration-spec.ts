import { readFile } from 'node:fs/promises';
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
  VIDEO_PROCESSING_JOB,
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
import { deleteStorageObjects } from '../../test/storage-cleanup';
import { isolateQueuePrefix } from '../../test/queue-prefix';
import { createFixtureClip } from '../../test/video-fixture';
import { User } from '../../users/entities/user.entity';
import { generatePublicId } from '../public-id.util';
import { UploadPart } from '../upload-part.entity';
import { UploadSession } from '../upload-session.entity';
import { Video, VideoStatus } from '../video.entity';
import { VideosProcessingModule } from './processing.module';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';
const COMPLETION_TIMEOUT_MS = 30_000;

describe('VideoProcessor (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let storageService: StorageService;
  let queue: Queue;
  let queueEvents: QueueEvents;
  let restoreQueuePrefix: () => void;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  const writtenKeys: string[] = [];

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;
    restoreQueuePrefix = isolateQueuePrefix('video-processor');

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
    queue = moduleRef.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    queueEvents = moduleRef.get<QueueEvents>(VIDEO_PROCESSING_QUEUE_EVENTS);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);

    await queueEvents.waitUntilReady();
  });

  afterAll(async () => {
    await deleteStorageObjects(writtenKeys);
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
    restoreQueuePrefix();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.drain();
  });

  let counter = 0;

  async function createProcessingVideo(): Promise<Video> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `processor_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Processor Owner ${suffix}`,
        nickname: `processorowner${suffix}`,
        user_id: user.id,
      }),
    );
    const publicId = generatePublicId();
    const sourceKey = `videos/${channel.id}/${publicId}/source.mp4`;

    return videoRepository.save(
      videoRepository.create({
        public_id: publicId,
        channel_id: channel.id,
        original_filename: 'clip.mp4',
        source_key: sourceKey,
        status: VideoStatus.Processing,
      }),
    );
  }

  /** Waits for the worker to finish the job the flow published. */
  async function processAndWait(video: Video): Promise<Job> {
    const published = await queue.add(VIDEO_PROCESSING_JOB, {
      videoId: video.id,
      publicId: video.public_id,
      sourceKey: video.source_key,
      channelId: video.channel_id,
    });

    const state = await published.getState();

    if (state !== 'completed' && state !== 'failed') {
      await published.waitUntilFinished(queueEvents, COMPLETION_TIMEOUT_MS);
    }

    return published;
  }

  /** Awaits the row reaching a terminal status, whatever the job's own events did. */
  async function awaitVideoTerminal(publicId: string): Promise<Video> {
    const deadline = Date.now() + COMPLETION_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const video = await videoRepository.findOneBy({ public_id: publicId });

      if (
        video &&
        (video.status === VideoStatus.Ready ||
          video.status === VideoStatus.Failed)
      ) {
        return video;
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    throw new Error(`Video ${publicId} never reached a terminal status`);
  }

  it('leaves a processed clip ready with its metadata and thumbnail object', async () => {
    const video = await createProcessingVideo();
    const fixture = await createFixtureClip({ withAudio: true });

    try {
      const source = await readFile(fixture.path);

      await storageService.putObject(video.source_key, source, 'video/mp4');
      writtenKeys.push(video.source_key);

      const job = await processAndWait(video);

      expect(await job.getState()).toBe('completed');

      const processed = await videoRepository.findOneByOrFail({
        public_id: video.public_id,
      });

      expect(processed.status).toBe(VideoStatus.Ready);
      expect(processed.duration_seconds).toBeCloseTo(
        fixture.durationSeconds,
        0,
      );
      expect(processed.width).toBe(320);
      expect(processed.height).toBe(240);
      expect(processed.video_codec).toBe('mpeg4');
      expect(processed.audio_codec).toBe('aac');
      expect(processed.processed_at).not.toBeNull();
      expect(processed.thumbnail_key).toBe(
        `videos/${video.channel_id}/${video.public_id}/thumbnail.jpg`,
      );

      writtenKeys.push(processed.thumbnail_key as string);

      const thumbnail = await storageService.headObject(
        processed.thumbnail_key as string,
      );

      expect(thumbnail).not.toBeNull();
      expect(thumbnail?.sizeBytes).toBeGreaterThan(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not change a ready video when the job is delivered again', async () => {
    const video = await createProcessingVideo();
    const fixture = await createFixtureClip({ withAudio: false });

    try {
      const source = await readFile(fixture.path);

      await storageService.putObject(video.source_key, source, 'video/mp4');
      writtenKeys.push(video.source_key);

      await processAndWait(video);

      const afterFirstRun = await videoRepository.findOneByOrFail({
        public_id: video.public_id,
      });

      expect(afterFirstRun.status).toBe(VideoStatus.Ready);

      await processAndWait(video);

      const afterSecondRun = await videoRepository.findOneByOrFail({
        public_id: video.public_id,
      });

      expect(afterSecondRun.status).toBe(VideoStatus.Ready);
      expect(afterSecondRun.processed_at?.toISOString()).toBe(
        afterFirstRun.processed_at?.toISOString(),
      );
      expect(afterSecondRun.thumbnail_key).toBe(afterFirstRun.thumbnail_key);
    } finally {
      await fixture.cleanup();
    }
  });

  it(
    'fails the video with a recorded reason once the three attempts are exhausted',
    async () => {
      const video = await createProcessingVideo();
      // No object exists at this key, so every attempt fails.

      await queue.add(VIDEO_PROCESSING_JOB, {
        videoId: video.id,
        publicId: video.public_id,
        sourceKey: video.source_key,
        channelId: video.channel_id,
      });

      // BullMQ's `failed` event — and so `waitUntilFinished`'s rejection — fires on
      // every failed attempt, not only the last one, so the terminal state is
      // awaited on the row the failure policy writes.
      const failed = await awaitVideoTerminal(video.public_id);

      expect(failed.status).toBe(VideoStatus.Failed);
      expect(failed.failure_reason).toBe('Object storage is unavailable');
      expect(failed.processed_at).toBeNull();
    },
    COMPLETION_TIMEOUT_MS + 10_000,
  );
});
