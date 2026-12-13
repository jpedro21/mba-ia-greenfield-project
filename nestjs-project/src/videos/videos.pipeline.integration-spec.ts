import { readFile } from 'node:fs/promises';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import redisConfig from '../config/redis.config';
import storageConfig from '../config/storage.config';
import {
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESSING_QUEUE_EVENTS,
} from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { isolateQueuePrefix } from '../test/queue-prefix';
import { deleteStorageObjects } from '../test/storage-cleanup';
import { createFixtureClip } from '../test/video-fixture';
import { User } from '../users/entities/user.entity';
import { VideosProcessingModule } from './processing/processing.module';
import { UploadPart } from './upload-part.entity';
import { UploadSession } from './upload-session.entity';
import { Video, VideoStatus } from './video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';
const COMPLETION_TIMEOUT_MS = 60_000;
const PART_NUMBER = 1;

/**
 * The phase's acceptance criterion in one suite: draft, parts, completion, real
 * worker consumption, and a `ready` video with its metadata and a thumbnail
 * object in storage — driven through the real endpoints' services against the
 * Compose stack (TD-14).
 */
describe('Video pipeline (integration)', () => {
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

  const writtenKeys: string[] = [];

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;
    restoreQueuePrefix = isolateQueuePrefix('video-pipeline');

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

  async function createOwner(): Promise<{ userId: string; channelId: string }> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `pipeline_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Pipeline Owner ${suffix}`,
        nickname: `pipelineowner${suffix}`,
        user_id: user.id,
      }),
    );

    return { userId: user.id, channelId: channel.id };
  }

  /** Waits for the worker to finish the job the flow published. */
  async function awaitJobFor(publicId: string): Promise<Job> {
    const deadline = Date.now() + COMPLETION_TIMEOUT_MS;
    let job: Job | undefined;

    while (Date.now() < deadline && !job) {
      const candidates = await queue.getJobs([
        'waiting',
        'active',
        'completed',
        'failed',
      ]);
      job = candidates.find(
        (candidate) =>
          (candidate.data as { publicId?: string }).publicId === publicId,
      );

      if (!job) await new Promise((resolve) => setTimeout(resolve, 100));
    }

    if (!job) throw new Error(`No processing job published for ${publicId}`);

    const state = await job.getState();

    if (state !== 'completed' && state !== 'failed') {
      await job.waitUntilFinished(queueEvents, COMPLETION_TIMEOUT_MS);
    }

    return job;
  }

  it(
    'drives a real upload of a generated clip to a ready video with a thumbnail',
    async () => {
      const owner = await createOwner();
      const fixture = await createFixtureClip({ withAudio: true });
      const clip = await readFile(fixture.path);

      try {
        // 1. Pre-register the draft and open the multipart upload.
        const draft = await videosService.createDraftUpload(
          {
            original_filename: 'clip.mp4',
            size_bytes: clip.byteLength,
            mime_type: 'video/mp4',
          },
          owner.userId,
        );

        expect(draft.status).toBe(VideoStatus.Draft);

        const session = await sessionRepository.findOneByOrFail({
          video_id: (
            await videoRepository.findOneByOrFail({
              public_id: draft.public_id,
            })
          ).id,
        });

        writtenKeys.push(session.object_key);

        // 2. Mint a part URL and PUT the bytes straight to storage.
        const minted = await videosService.mintPartUrls(
          draft.public_id,
          [PART_NUMBER],
          owner.userId,
        );
        const put = await fetch(minted.parts[0].url, {
          method: 'PUT',
          body: new Uint8Array(clip),
        });

        expect(put.status).toBe(200);

        const etag = put.headers.get('etag') as string;

        // 3. Complete the upload, which publishes the processing job.
        const completed = await videosService.completeUpload(
          draft.public_id,
          [{ part_number: PART_NUMBER, etag }],
          owner.userId,
        );

        expect(completed.status).toBe(VideoStatus.Processing);

        // 4. Let the real worker consume the job.
        const job = await awaitJobFor(draft.public_id);

        expect(await job.getState()).toBe('completed');

        // 5. The video is ready with metadata extracted by the real ffmpeg/ffprobe.
        const video = await videoRepository.findOneByOrFail({
          public_id: draft.public_id,
        });

        expect(video.status).toBe(VideoStatus.Ready);
        expect(video.duration_seconds).toBeCloseTo(fixture.durationSeconds, 0);
        expect(video.width).toBe(320);
        expect(video.height).toBe(240);
        expect(video.video_codec).toBe('mpeg4');
        expect(video.audio_codec).toBe('aac');
        expect(video.processed_at).not.toBeNull();
        expect(video.thumbnail_key).toBe(
          `videos/${owner.channelId}/${draft.public_id}/thumbnail.jpg`,
        );

        writtenKeys.push(video.thumbnail_key as string);

        const thumbnail = await storageService.headObject(
          video.thumbnail_key as string,
        );

        expect(thumbnail).not.toBeNull();
        expect(thumbnail?.sizeBytes).toBeGreaterThan(0);

        // 6. The read path reports the same state the worker persisted.
        const readBack = await videosService.findByPublicId(
          draft.public_id,
          owner.userId,
        );

        expect(readBack.status).toBe(VideoStatus.Ready);
        expect(readBack.duration_seconds).toBeCloseTo(
          fixture.durationSeconds,
          0,
        );
        expect(readBack.failure_reason).toBeNull();

        // 7. And playback is deliverable by ranged fetch, without the API in the
        //    byte path.
        const playback = await videosService.mintPlaybackUrl(
          draft.public_id,
          undefined,
          owner.userId,
        );
        const ranged = await fetch(playback.url, {
          headers: { Range: 'bytes=0-15' },
        });

        expect(ranged.status).toBe(206);

        await ranged.text();
      } finally {
        await fixture.cleanup();
      }
    },
    COMPLETION_TIMEOUT_MS + 30_000,
  );
});
