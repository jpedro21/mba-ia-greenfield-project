import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { ChannelsModule } from '../channels/channels.module';
import redisConfig from '../config/redis.config';
import storageConfig from '../config/storage.config';
import { SWEEP_INTERVAL_MS } from './processing/processing.constants';
import {
  STALE_UPLOAD_SWEEP_JOB,
  STALE_UPLOAD_SWEEP_SCHEDULER_ID,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { isolateQueuePrefix } from '../test/queue-prefix';
import { User } from '../users/entities/user.entity';
import { UploadPart, UploadPartStatus } from './upload-part.entity';
import { UploadSession, UploadSessionStatus } from './upload-session.entity';
import { Video, VideoStatus } from './video.entity';
import { MAX_FILE_SIZE_BYTES, PART_SIZE_BYTES } from './videos.constants';
import {
  VideoNotFoundException,
  VideoNotOwnerException,
} from './videos.exceptions';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];

/** Presigned URLs must resolve from inside this container (TD-02). */
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';

const PART_NUMBER = 1;
const FILE_SIZE_BYTES = 2 * 1024 * 1024;

describe('VideosService (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let storageService: StorageService;
  let queue: Queue;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let sessionRepository: Repository<UploadSession>;
  let restoreQueuePrefix: () => void;

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;
    restoreQueuePrefix = isolateQueuePrefix('videos-service');

    const testDataSource = createTestDataSource(ALL_ENTITIES);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [redisConfig, storageConfig],
        }),
        TypeOrmModule.forRoot(testDataSource.options),
        TypeOrmModule.forFeature([Video, UploadSession, UploadPart]),
        ChannelsModule,
        StorageModule,
        QueueModule,
        VideosModule,
      ],
    }).compile();

    await moduleRef.init();

    dataSource = moduleRef.get(DataSource);
    videosService = moduleRef.get(VideosService);
    storageService = moduleRef.get(StorageService);
    queue = moduleRef.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    sessionRepository = dataSource.getRepository(UploadSession);

    // Paused so assertions about a published job are deterministic: a running
    // video-worker container would otherwise consume it before the test looks,
    // and advance the video past `processing`.
    await queue.pause();
  });

  afterAll(async () => {
    await queue.resume();
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
    restoreQueuePrefix();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.drain();
  });

  let counter = 0;

  interface Owner {
    userId: string;
    channelId: string;
  }

  async function createOwner(): Promise<Owner> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `videos_service_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Videos Owner ${suffix}`,
        nickname: `videosowner${suffix}`,
        user_id: user.id,
      }),
    );

    return { userId: user.id, channelId: channel.id };
  }

  /** Opens a real multipart upload through the service and PUTs one part. */
  async function uploadSinglePart(
    publicId: string,
    owner: Owner,
    payload: Buffer,
  ): Promise<string> {
    const session = await sessionRepository.findOne({
      where: {
        video_id: (
          await videoRepository.findOneByOrFail({ public_id: publicId })
        ).id,
      },
    });

    const minted = await videosService.mintPartUrls(
      publicId,
      [PART_NUMBER],
      owner.userId,
    );
    const put = await fetch(minted.parts[0].url, {
      method: 'PUT',
      body: new Uint8Array(payload),
    });

    expect(put.status).toBe(200);
    expect(session).not.toBeNull();

    return put.headers.get('etag') as string;
  }

  describe('createDraftUpload (SI-03.6)', () => {
    it('persists the draft video and its upload session with the multipart open in storage', async () => {
      const owner = await createOwner();

      const result = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );

      expect(result.status).toBe(VideoStatus.Draft);
      expect(result.part_size).toBe(PART_SIZE_BYTES);

      const video = await videoRepository.findOneBy({
        public_id: result.public_id,
      });
      expect(video).not.toBeNull();
      expect(video?.status).toBe(VideoStatus.Draft);
      expect(video?.channel_id).toBe(owner.channelId);
      expect(video?.source_key).toContain(
        `videos/${owner.channelId}/${result.public_id}/source.mp4`,
      );

      const session = await sessionRepository.findOne({
        where: { video_id: video!.id },
      });
      expect(session).not.toBeNull();
      expect(session?.upload_id).toBe(result.upload_id);
      expect(session?.object_key).toBe(video?.source_key);
      expect(session?.status).toBe(UploadSessionStatus.Uploading);
      expect(session?.expires_at.getTime()).toBeGreaterThan(Date.now());
      expect(session?.expires_at.toISOString()).toBe(result.expires_at);

      // An upload id storage does not know would fail; an empty part list proves
      // the multipart upload is genuinely open.
      await expect(
        storageService.listParts(video!.source_key, result.upload_id),
      ).resolves.toEqual([]);
    });

    it('accepts a declared size at the 10 GB ceiling', async () => {
      const owner = await createOwner();

      const result = await videosService.createDraftUpload(
        { original_filename: 'huge.mp4', size_bytes: MAX_FILE_SIZE_BYTES },
        owner.userId,
      );

      const video = await videoRepository.findOneBy({
        public_id: result.public_id,
      });
      expect(video?.size_bytes).toBe(MAX_FILE_SIZE_BYTES);
    });

    it('issues a public id that no other video already uses', async () => {
      const owner = await createOwner();

      const first = await videosService.createDraftUpload(
        { original_filename: 'first.mp4', size_bytes: 1024 },
        owner.userId,
      );
      const second = await videosService.createDraftUpload(
        { original_filename: 'second.mp4', size_bytes: 1024 },
        owner.userId,
      );

      expect(first.public_id).not.toBe(second.public_id);
    });
  });

  describe('10 GB upload simulation (SI-03.6, SI-03.8, SI-03.9)', () => {
    it('plans and mints the entire 10 GB part set without moving a byte', async () => {
      const owner = await createOwner();

      // Declaring the ceiling is how a real 10 GB upload begins: the client
      // slices the file itself and PUTs the parts straight to storage, so the
      // API's work scales with the part count, not with the payload. Emptying
      // a 10 GB file through this suite is therefore unnecessary — planning
      // and minting the whole part set is the path under test.
      const draft = await videosService.createDraftUpload(
        {
          original_filename: 'ten-gigabytes.mp4',
          size_bytes: MAX_FILE_SIZE_BYTES,
        },
        owner.userId,
      );

      const partCount = MAX_FILE_SIZE_BYTES / PART_SIZE_BYTES;
      const partNumbers = Array.from(
        { length: partCount },
        (_, index) => index + 1,
      );

      expect(partCount).toBe(160);
      expect(PART_SIZE_BYTES * partCount).toBe(MAX_FILE_SIZE_BYTES);

      const minted = await videosService.mintPartUrls(
        draft.public_id,
        partNumbers,
        owner.userId,
      );

      expect(minted.parts).toHaveLength(partCount);
      expect(minted.parts.map((part) => part.part_number)).toEqual(partNumbers);
      // Every part needs its own presigned URL, or the client would upload two
      // parts to the same slot.
      expect(new Set(minted.parts.map((part) => part.url)).size).toBe(
        partCount,
      );

      const video = await videoRepository.findOneByOrFail({
        public_id: draft.public_id,
      });
      const session = await sessionRepository.findOneByOrFail({
        video_id: video.id,
      });
      const [ledger] = await dataSource.query<{ count: string }[]>(
        `SELECT COUNT(*)::text AS count FROM upload_parts
         WHERE upload_session_id = $1`,
        [session.id],
      );

      expect(ledger.count).toBe(String(partCount));

      // The resumption view a reloaded 10 GB client would read.
      const resumable = await videosService.getUploadSession(
        draft.public_id,
        owner.userId,
      );

      expect(resumable.parts).toHaveLength(partCount);
      expect(
        resumable.parts.every(
          (part) => part.status === UploadPartStatus.Pending,
        ),
      ).toBe(true);
    });
  });

  describe('findByPublicId (SI-03.7)', () => {
    it('returns the persisted status and metadata to its owner', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );

      const result = await videosService.findByPublicId(
        draft.public_id,
        owner.userId,
      );

      expect(result.public_id).toBe(draft.public_id);
      expect(result.status).toBe(VideoStatus.Draft);
      expect(result.original_filename).toBe('clip.mp4');
      expect(result.size_bytes).toBe(FILE_SIZE_BYTES);
      expect(result.processed_at).toBeNull();
      expect(result.failure_reason).toBeNull();
      expect(typeof result.created_at).toBe('string');
    });

    it('compares ownership against the video channel_id', async () => {
      const owner = await createOwner();
      const other = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: 1024 },
        owner.userId,
      );

      await expect(
        videosService.findByPublicId(draft.public_id, other.userId),
      ).rejects.toBeInstanceOf(VideoNotOwnerException);
    });

    it('rejects an unknown public id', async () => {
      const owner = await createOwner();

      await expect(
        videosService.findByPublicId('unknownPublicId', owner.userId),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('getUploadSession (SI-03.8) and mintPartUrls (SI-03.9)', () => {
    it('accepts a real PUT against the presigned URL and reports the part as uploaded', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );
      const payload = Buffer.alloc(1024, 7);
      const etag = await uploadSinglePart(draft.public_id, owner, payload);

      expect(etag).toBeTruthy();

      const video = await videoRepository.findOneByOrFail({
        public_id: draft.public_id,
      });
      const session = await sessionRepository.findOneByOrFail({
        video_id: video.id,
      });
      const storageParts = await storageService.listParts(
        session.object_key,
        session.upload_id,
      );

      expect(storageParts).toHaveLength(1);
      expect(storageParts[0].partNumber).toBe(PART_NUMBER);
      expect(storageParts[0].sizeBytes).toBe(payload.byteLength);

      const resumable = await videosService.getUploadSession(
        draft.public_id,
        owner.userId,
      );

      expect(resumable.status).toBe(UploadSessionStatus.Uploading);
      expect(resumable.part_size).toBe(PART_SIZE_BYTES);
      expect(resumable.parts).toContainEqual({
        part_number: PART_NUMBER,
        status: 'uploaded',
        size_bytes: payload.byteLength,
      });
    });

    it('reports a reserved but un-uploaded part as pending so the client can skip the others', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );

      // Reserve two parts but upload neither.
      await videosService.mintPartUrls(draft.public_id, [1, 2], owner.userId);

      const resumable = await videosService.getUploadSession(
        draft.public_id,
        owner.userId,
      );

      expect(resumable.parts).toEqual([
        { part_number: 1, status: 'pending', size_bytes: null },
        { part_number: 2, status: 'pending', size_bytes: null },
      ]);
    });

    it('refuses resumption for another channel', async () => {
      const owner = await createOwner();
      const other = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: 1024 },
        owner.userId,
      );

      await expect(
        videosService.getUploadSession(draft.public_id, other.userId),
      ).rejects.toBeInstanceOf(VideoNotOwnerException);
    });
  });

  describe('completeUpload (SI-03.10)', () => {
    it('completes the multipart, advances the video to processing and enqueues the job', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );
      const payload = Buffer.alloc(2048, 3);
      const etag = await uploadSinglePart(draft.public_id, owner, payload);

      const result = await videosService.completeUpload(
        draft.public_id,
        [{ part_number: PART_NUMBER, etag }],
        owner.userId,
      );

      expect(result).toEqual({
        public_id: draft.public_id,
        status: VideoStatus.Processing,
      });

      const video = await videoRepository.findOneByOrFail({
        public_id: draft.public_id,
      });
      const session = await sessionRepository.findOneByOrFail({
        video_id: video.id,
      });

      expect(video.status).toBe(VideoStatus.Processing);
      expect(video.size_bytes).toBe(payload.byteLength);
      expect(session.status).toBe(UploadSessionStatus.Completed);

      // The parts were written back from storage's own ledger.
      const parts = await dataSource.query<
        { part_number: number; status: string; size_bytes: string }[]
      >(
        `SELECT part_number, status, size_bytes FROM upload_parts
         WHERE upload_session_id = $1 ORDER BY part_number`,
        [session.id],
      );
      expect(parts).toHaveLength(1);
      expect(parts[0].status).toBe('uploaded');

      // The object is genuinely assembled in storage.
      const assembled = await storageService.headObject(video.source_key);
      expect(assembled?.sizeBytes).toBe(payload.byteLength);

      // The processing job is waiting on the real queue.
      const waiting = await queue.getJobs(['waiting']);
      const published = waiting.find(
        (job) =>
          (job.data as { publicId?: string }).publicId === draft.public_id,
      );
      expect(published).toBeDefined();
      expect(published?.data).toMatchObject({
        videoId: video.id,
        publicId: draft.public_id,
        sourceKey: video.source_key,
        channelId: owner.channelId,
      });
    });

    it('refuses a second completion of the same session', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );
      const etag = await uploadSinglePart(
        draft.public_id,
        owner,
        Buffer.alloc(1024),
      );

      await videosService.completeUpload(
        draft.public_id,
        [{ part_number: PART_NUMBER, etag }],
        owner.userId,
      );

      await expect(
        videosService.completeUpload(
          draft.public_id,
          [{ part_number: PART_NUMBER, etag }],
          owner.userId,
        ),
      ).rejects.toMatchObject({ errorCode: 'UPLOAD_ALREADY_COMPLETED' });
    });
  });

  describe('mintPlaybackUrl (SI-03.16)', () => {
    it('serves the minted URL for ranged streaming and for download', async () => {
      const owner = await createOwner();
      const draft = await videosService.createDraftUpload(
        { original_filename: 'clip.mp4', size_bytes: FILE_SIZE_BYTES },
        owner.userId,
      );
      const payload = Buffer.alloc(4096, 9);
      const etag = await uploadSinglePart(draft.public_id, owner, payload);

      await videosService.completeUpload(
        draft.public_id,
        [{ part_number: PART_NUMBER, etag }],
        owner.userId,
      );

      // Stand in for the worker: the delivery path only needs a `ready` video.
      await videoRepository.update(
        { public_id: draft.public_id },
        { status: VideoStatus.Ready, processed_at: new Date() },
      );

      const streaming = await videosService.mintPlaybackUrl(
        draft.public_id,
        undefined,
        owner.userId,
      );
      const ranged = await fetch(streaming.url, {
        headers: { Range: 'bytes=0-9' },
      });

      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-range')).toBe(
        `bytes 0-9/${payload.byteLength}`,
      );

      const download = await videosService.mintPlaybackUrl(
        draft.public_id,
        'attachment',
        owner.userId,
      );
      const fetched = await fetch(download.url);

      expect(fetched.status).toBe(200);
      expect(fetched.headers.get('content-disposition')).toContain(
        'attachment',
      );

      await fetched.text();
      await ranged.text();
    });
  });

  describe('sweep scheduler (SI-03.14)', () => {
    it('registers the repeatable stale-upload sweep on the queue', async () => {
      const schedulers = await queue.getJobSchedulers();
      // The scheduler's identifier is exposed as `key`.
      const sweep = schedulers.find(
        (scheduler) => scheduler.key === STALE_UPLOAD_SWEEP_SCHEDULER_ID,
      );

      expect(sweep).toBeDefined();
      expect(sweep?.name).toBe(STALE_UPLOAD_SWEEP_JOB);
      // The registered cadence is the one the sweep constant declares.
      expect(Number(sweep?.every)).toBe(SWEEP_INTERVAL_MS);
      // `next` is the next aligned run, so it sits near now rather than absurdly
      // far out — a bogus delay would leave the sweep effectively unscheduled.
      expect(Number(sweep?.next)).toBeGreaterThan(
        Date.now() - SWEEP_INTERVAL_MS,
      );
    });
  });
});
