import { DataSource, Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { ChannelsService } from '../channels/channels.service';
import type { Channel } from '../channels/entities/channel.entity';
import { VIDEO_PROCESSING_JOB } from '../queue/queue.constants';
import type { VideoProcessingJobData } from '../queue/queue.types';
import { StorageService } from '../storage/storage.service';
import { StorageUnavailableException } from '../storage/storage.exceptions';
import { UploadPart, UploadPartStatus } from './upload-part.entity';
import { UploadSession, UploadSessionStatus } from './upload-session.entity';
import { Video, VideoStatus } from './video.entity';
import { MAX_FILE_SIZE_BYTES, PART_SIZE_BYTES } from './videos.constants';
import {
  ChannelNotFoundException,
  FileSizeExceedsLimitException,
  UploadAlreadyCompletedException,
  UploadPartsMismatchException,
  UploadSessionNotActiveException,
  VideoNotFoundException,
  VideoNotOwnerException,
  VideoNotReadyException,
  VideoProcessingFailedException,
} from './videos.exceptions';
import { VideosService } from './videos.service';

const CHANNEL_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER_CHANNEL_ID = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const VIDEO_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const PUBLIC_ID = 'aB3xY7pQr9Zk';
const USER_ID = 'user-1';
const SOURCE_KEY = `videos/${CHANNEL_ID}/${PUBLIC_ID}/source.mp4`;
const UPLOAD_ID = 'multipart-upload-id';
const NOW = new Date('2026-12-13T12:00:00.000Z');

function createVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: VIDEO_ID,
    public_id: PUBLIC_ID,
    channel_id: CHANNEL_ID,
    original_filename: 'clip.mp4',
    source_key: SOURCE_KEY,
    thumbnail_key: null,
    status: VideoStatus.Draft,
    size_bytes: 1024,
    duration_seconds: null,
    width: null,
    height: null,
    video_codec: null,
    audio_codec: null,
    failure_reason: null,
    processed_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Video;
}

function createSession(overrides: Partial<UploadSession> = {}): UploadSession {
  return {
    id: 'session-1',
    video_id: VIDEO_ID,
    upload_id: UPLOAD_ID,
    object_key: SOURCE_KEY,
    part_size: PART_SIZE_BYTES,
    status: UploadSessionStatus.Uploading,
    expires_at: new Date('2026-12-14T12:00:00.000Z'),
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as UploadSession;
}

/** Fields written through the transactional `manager.save` in draft creation. */
type ManagerSaveArg = {
  id?: string;
  public_id?: string;
  channel_id?: string;
  original_filename?: string;
  source_key?: string;
  status?: VideoStatus | UploadSessionStatus;
  size_bytes?: number;
  upload_id?: string;
  object_key?: string;
  part_size?: number;
  expires_at?: Date;
  video_id?: string;
};

type PartReservation = {
  upload_session_id?: string;
  part_number: number;
  status: UploadPartStatus;
  size_bytes?: number | null;
};

type ListedPart = {
  partNumber: number;
  etag: string;
  sizeBytes: number;
};

type SignedUrl = { url: string; expiresAt: Date };

interface MockManager {
  create: jest.MockedFunction<(entity: unknown, values: object) => object>;
  save: jest.MockedFunction<
    (values: ManagerSaveArg) => Promise<ManagerSaveArg & { id: string }>
  >;
  update: jest.MockedFunction<
    (entity: unknown, criteria: object, partial: object) => Promise<void>
  >;
}

interface Mocks {
  manager: MockManager;
  dataSource: {
    transaction: jest.MockedFunction<
      (callback: (m: MockManager) => unknown) => unknown
    >;
  };
  storage: {
    buildSourceKey: jest.MockedFunction<
      (channelId: string, publicId: string, filename: string) => string
    >;
    createMultipartUpload: jest.MockedFunction<
      (key: string, contentType?: string) => Promise<string>
    >;
    listParts: jest.MockedFunction<
      (key: string, uploadId: string) => Promise<ListedPart[]>
    >;
    completeMultipartUpload: jest.MockedFunction<
      (
        key: string,
        uploadId: string,
        parts: { partNumber: number; etag: string }[],
      ) => Promise<void>
    >;
    signUploadPart: jest.MockedFunction<
      (key: string, uploadId: string, partNumber: number) => Promise<SignedUrl>
    >;
    signGetObject: jest.MockedFunction<
      (key: string, disposition: string) => Promise<SignedUrl>
    >;
    headObject: jest.MockedFunction<
      (key: string) => Promise<{ sizeBytes: number } | null>
    >;
  };
  channels: {
    findByUserId: jest.MockedFunction<
      (userId: string) => Promise<Channel | null>
    >;
  };
  videoRepository: {
    findOne: jest.MockedFunction<(options: object) => Promise<Video | null>>;
    exists: jest.MockedFunction<(options: object) => Promise<boolean>>;
  };
  sessionRepository: {
    findOne: jest.MockedFunction<
      (options: object) => Promise<UploadSession | null>
    >;
  };
  partRepository: {
    find: jest.MockedFunction<(options: object) => Promise<PartReservation[]>>;
    create: jest.MockedFunction<(values: PartReservation) => PartReservation>;
    save: jest.MockedFunction<
      (rows: PartReservation[]) => Promise<PartReservation[]>
    >;
    update: jest.MockedFunction<
      (criteria: object, partial: object) => Promise<void>
    >;
  };
  queue: {
    add: jest.MockedFunction<
      (name: string, data: VideoProcessingJobData) => Promise<{ id: string }>
    >;
  };
}

function buildMocks(): Mocks {
  const manager: MockManager = {
    create: jest.fn((_entity: unknown, values: object) => values),
    save: jest.fn((values: ManagerSaveArg) =>
      Promise.resolve({ id: VIDEO_ID, ...values }),
    ),
    update: jest.fn().mockResolvedValue(undefined),
  };

  return {
    manager,
    dataSource: {
      transaction: jest.fn((callback: (m: MockManager) => unknown) =>
        callback(manager),
      ),
    },
    storage: {
      buildSourceKey: jest.fn(
        (channelId: string, publicId: string, filename: string) =>
          `videos/${channelId}/${publicId}/source.${filename.split('.').pop()}`,
      ),
      createMultipartUpload: jest.fn().mockResolvedValue(UPLOAD_ID),
      listParts: jest.fn().mockResolvedValue([]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      signUploadPart: jest.fn().mockResolvedValue({
        url: 'http://storage:9000/presigned-part',
        expiresAt: new Date('2026-12-13T13:00:00.000Z'),
      }),
      signGetObject: jest.fn().mockResolvedValue({
        url: 'http://storage:9000/presigned-get',
        expiresAt: new Date('2026-12-13T13:00:00.000Z'),
      }),
      headObject: jest.fn().mockResolvedValue({ sizeBytes: 1024 }),
    },
    channels: {
      findByUserId: jest
        .fn()
        .mockResolvedValue({ id: CHANNEL_ID, user_id: USER_ID } as Channel),
    },
    videoRepository: {
      findOne: jest.fn().mockResolvedValue(null),
      exists: jest.fn().mockResolvedValue(false),
    },
    sessionRepository: {
      findOne: jest.fn().mockResolvedValue(null),
    },
    partRepository: {
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((values: PartReservation) => values),
      save: jest.fn((rows: PartReservation[]) => Promise.resolve(rows)),
      update: jest.fn().mockResolvedValue(undefined),
    },
    queue: { add: jest.fn().mockResolvedValue({ id: 'job-1' }) },
  };
}

function createService(mocks: Mocks): VideosService {
  return new VideosService(
    mocks.dataSource as unknown as DataSource,
    mocks.storage as unknown as StorageService,
    mocks.channels as unknown as ChannelsService,
    mocks.videoRepository as unknown as Repository<Video>,
    mocks.sessionRepository as unknown as Repository<UploadSession>,
    mocks.partRepository as unknown as Repository<UploadPart>,
    mocks.queue as unknown as Queue<VideoProcessingJobData>,
  );
}

describe('VideosService (unit)', () => {
  let mocks: Mocks;
  let service: VideosService;

  beforeEach(() => {
    mocks = buildMocks();
    service = createService(mocks);
  });

  describe('createDraftUpload', () => {
    const dto = {
      original_filename: 'clip.mp4',
      size_bytes: 5 * 1024 * 1024,
    };

    it('rejects a declared size above the 10 GB ceiling with FILE_SIZE_EXCEEDS_LIMIT', async () => {
      const error = await service
        .createDraftUpload(
          { ...dto, size_bytes: MAX_FILE_SIZE_BYTES + 1 },
          USER_ID,
        )
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(FileSizeExceedsLimitException);
      expect(error).toMatchObject({
        errorCode: 'FILE_SIZE_EXCEEDS_LIMIT',
        httpStatus: 400,
      });

      // The ceiling is checked before any storage or database work.
      expect(mocks.storage.createMultipartUpload).not.toHaveBeenCalled();
      expect(mocks.dataSource.transaction).not.toHaveBeenCalled();
    });

    it('accepts a declared size exactly at the ceiling', async () => {
      const result = await service.createDraftUpload(
        { ...dto, size_bytes: MAX_FILE_SIZE_BYTES },
        USER_ID,
      );

      expect(result.status).toBe(VideoStatus.Draft);
    });

    it('composes the source key from the caller channel, the generated id and the filename', async () => {
      const result = await service.createDraftUpload(dto, USER_ID);

      expect(mocks.storage.buildSourceKey).toHaveBeenCalledWith(
        CHANNEL_ID,
        result.public_id,
        'clip.mp4',
      );
      expect(mocks.storage.createMultipartUpload).toHaveBeenCalledWith(
        expect.stringContaining(
          `videos/${CHANNEL_ID}/${result.public_id}/source.mp4`,
        ),
        undefined,
      );
    });

    it('passes the client MIME type through as the multipart content type', async () => {
      await service.createDraftUpload(
        { ...dto, mime_type: 'video/mp4' },
        USER_ID,
      );

      expect(mocks.storage.createMultipartUpload).toHaveBeenCalledWith(
        expect.any(String),
        'video/mp4',
      );
    });

    it('persists the draft video and its upload session in one transaction', async () => {
      const result = await service.createDraftUpload(dto, USER_ID);

      expect(mocks.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.manager.save).toHaveBeenCalledTimes(2);

      const savedVideo = mocks.manager.save.mock.calls[0][0];
      expect(savedVideo).toMatchObject({
        public_id: result.public_id,
        channel_id: CHANNEL_ID,
        original_filename: 'clip.mp4',
        status: VideoStatus.Draft,
        size_bytes: dto.size_bytes,
      });
      // The key embeds the freshly generated public id, which is random.
      expect(savedVideo.source_key).toContain(result.public_id);

      const savedSession = mocks.manager.save.mock.calls[1][0];
      expect(savedSession).toMatchObject({
        upload_id: UPLOAD_ID,
        part_size: PART_SIZE_BYTES,
        status: UploadSessionStatus.Uploading,
      });
      expect(savedSession.object_key).toContain(result.public_id);
      expect(savedSession.expires_at).toBeInstanceOf(Date);

      expect(result.expires_at).toBe(savedSession.expires_at?.toISOString());
      expect(result.upload_id).toBe(UPLOAD_ID);
      expect(result.part_size).toBe(PART_SIZE_BYTES);
    });

    it('leaves no orphan video when the multipart upload cannot be opened', async () => {
      mocks.storage.createMultipartUpload.mockRejectedValueOnce(
        new StorageUnavailableException('CreateMultipartUpload'),
      );

      await expect(
        service.createDraftUpload(dto, USER_ID),
      ).rejects.toBeInstanceOf(StorageUnavailableException);

      // Storage runs first, so a failure there means no rows were ever written.
      expect(mocks.dataSource.transaction).not.toHaveBeenCalled();
      expect(mocks.manager.save).not.toHaveBeenCalled();
    });

    it('reports a caller without a channel rather than creating an unowned video', async () => {
      mocks.channels.findByUserId.mockResolvedValueOnce(null);

      await expect(
        service.createDraftUpload(dto, USER_ID),
      ).rejects.toBeInstanceOf(ChannelNotFoundException);

      expect(mocks.storage.createMultipartUpload).not.toHaveBeenCalled();
    });
  });

  describe('assertOwnedByUser', () => {
    it('returns the video for its owner', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());

      const video = await service.assertOwnedByUser(PUBLIC_ID, USER_ID);

      expect(video.public_id).toBe(PUBLIC_ID);
      expect(mocks.channels.findByUserId).toHaveBeenCalledWith(USER_ID);
    });

    it('rejects a video owned by another channel with VIDEO_NOT_OWNER', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ channel_id: OTHER_CHANNEL_ID }),
      );

      const error = await service
        .assertOwnedByUser(PUBLIC_ID, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(VideoNotOwnerException);
      expect(error).toMatchObject({
        errorCode: 'VIDEO_NOT_OWNER',
        httpStatus: 403,
      });
    });

    it('rejects an unknown public id with VIDEO_NOT_FOUND', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(null);

      const error = await service
        .assertOwnedByUser(PUBLIC_ID, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(VideoNotFoundException);
      expect(error).toMatchObject({
        errorCode: 'VIDEO_NOT_FOUND',
        httpStatus: 404,
      });

      // The channel lookup is skipped once the video is known to be absent.
      expect(mocks.channels.findByUserId).not.toHaveBeenCalled();
    });
  });

  describe('findByPublicId', () => {
    it('returns the persisted status and processing metadata', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({
          status: VideoStatus.Ready,
          duration_seconds: 12.5,
          width: 1920,
          height: 1080,
          video_codec: 'h264',
          audio_codec: 'aac',
          thumbnail_key: SOURCE_KEY.replace('source.mp4', 'thumbnail.jpg'),
          processed_at: NOW,
        }),
      );

      const result = await service.findByPublicId(PUBLIC_ID, USER_ID);

      expect(result.status).toBe(VideoStatus.Ready);
      expect(result.duration_seconds).toBe(12.5);
      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
      expect(result.video_codec).toBe('h264');
      expect(result.audio_codec).toBe('aac');
      expect(result.processed_at).toBe(NOW.toISOString());
      expect(result.failure_reason).toBeNull();
    });
  });

  describe('getUploadSession', () => {
    it('reports storage-confirmed parts as uploaded and reservations as pending', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: '"etag-1"', sizeBytes: 1024 },
      ]);
      mocks.partRepository.find.mockResolvedValueOnce([
        { part_number: 1, status: UploadPartStatus.Pending, size_bytes: null },
        { part_number: 2, status: UploadPartStatus.Pending, size_bytes: null },
      ]);

      const result = await service.getUploadSession(PUBLIC_ID, USER_ID);

      expect(result.status).toBe(UploadSessionStatus.Uploading);
      expect(result.part_size).toBe(PART_SIZE_BYTES);
      expect(result.parts).toEqual([
        { part_number: 1, status: UploadPartStatus.Uploaded, size_bytes: 1024 },
        { part_number: 2, status: UploadPartStatus.Pending, size_bytes: null },
      ]);
      expect(mocks.storage.listParts).toHaveBeenCalledWith(
        SOURCE_KEY,
        UPLOAD_ID,
      );
    });

    it('lets a client compute its resume point from the reported part numbers', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: '"etag-1"', sizeBytes: 1024 },
        { partNumber: 2, etag: '"etag-2"', sizeBytes: 1024 },
      ]);

      const result = await service.getUploadSession(PUBLIC_ID, USER_ID);

      const uploadedNumbers = result.parts
        .filter((part) => part.status === UploadPartStatus.Uploaded)
        .map((part) => part.part_number);

      expect(uploadedNumbers).toEqual([1, 2]);
      expect(
        result.parts.some((part) => part.status === UploadPartStatus.Pending),
      ).toBe(false);
    });

    it('maps an unknown video to VIDEO_NOT_FOUND', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(null);

      await expect(
        service.getUploadSession(PUBLIC_ID, USER_ID),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it('maps a video without a session to VIDEO_NOT_FOUND', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(null);

      await expect(
        service.getUploadSession(PUBLIC_ID, USER_ID),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('mintPartUrls', () => {
    it('emits exactly one presigned URL per requested part number', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());

      const result = await service.mintPartUrls(PUBLIC_ID, [1, 2, 3], USER_ID);

      expect(mocks.storage.signUploadPart).toHaveBeenCalledTimes(3);
      expect(result.parts.map((part) => part.part_number)).toEqual([1, 2, 3]);
      expect(result.parts[0].url).toBe('http://storage:9000/presigned-part');
      expect(result.parts[0].expires_at).toBe(
        new Date('2026-12-13T13:00:00.000Z').toISOString(),
      );
    });

    it('records a reservation as pending for each unreserved part number', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.partRepository.find.mockResolvedValueOnce([
        { part_number: 1, status: UploadPartStatus.Uploaded, size_bytes: 1024 },
      ]);

      await service.mintPartUrls(PUBLIC_ID, [1, 2], USER_ID);

      expect(mocks.partRepository.save).toHaveBeenCalledTimes(1);
      expect(mocks.partRepository.save.mock.calls[0][0]).toEqual([
        expect.objectContaining({
          upload_session_id: 'session-1',
          part_number: 2,
          status: UploadPartStatus.Pending,
        }),
      ]);
    });

    it('rejects a completed session with UPLOAD_ALREADY_COMPLETED', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(
        createSession({ status: UploadSessionStatus.Completed }),
      );

      const error = await service
        .mintPartUrls(PUBLIC_ID, [1], USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UploadAlreadyCompletedException);
      expect(error).toMatchObject({
        errorCode: 'UPLOAD_ALREADY_COMPLETED',
        httpStatus: 409,
      });
      expect(mocks.storage.signUploadPart).not.toHaveBeenCalled();
    });

    it('rejects an expired session with UPLOAD_SESSION_NOT_ACTIVE', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(
        createSession({ status: UploadSessionStatus.Expired }),
      );

      const error = await service
        .mintPartUrls(PUBLIC_ID, [1], USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UploadSessionNotActiveException);
      expect(error).toMatchObject({ errorCode: 'UPLOAD_SESSION_NOT_ACTIVE' });
    });

    it('rejects an aborted session with UPLOAD_SESSION_NOT_ACTIVE', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(
        createSession({ status: UploadSessionStatus.Aborted }),
      );

      await expect(
        service.mintPartUrls(PUBLIC_ID, [1], USER_ID),
      ).rejects.toBeInstanceOf(UploadSessionNotActiveException);
    });
  });

  describe('completeUpload', () => {
    const ledger = [{ part_number: 1, etag: '"etag-1"' }];

    it('rejects a ledger that diverges from storage with UPLOAD_PARTS_MISMATCH', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: '"etag-1"', sizeBytes: 1024 },
        { partNumber: 2, etag: '"etag-2"', sizeBytes: 1024 },
      ]);

      const error = await service
        .completeUpload(PUBLIC_ID, ledger, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UploadPartsMismatchException);
      expect(error).toMatchObject({ errorCode: 'UPLOAD_PARTS_MISMATCH' });
      expect(mocks.storage.completeMultipartUpload).not.toHaveBeenCalled();
      expect(mocks.queue.add).not.toHaveBeenCalled();
    });

    it('rejects a matching part number carrying the wrong etag', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: '"different"', sizeBytes: 1024 },
      ]);

      await expect(
        service.completeUpload(PUBLIC_ID, ledger, USER_ID),
      ).rejects.toBeInstanceOf(UploadPartsMismatchException);
    });

    it('rejects an already-completed session with UPLOAD_ALREADY_COMPLETED', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(
        createSession({ status: UploadSessionStatus.Completed }),
      );

      const error = await service
        .completeUpload(PUBLIC_ID, ledger, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UploadAlreadyCompletedException);
      expect(error).toMatchObject({ errorCode: 'UPLOAD_ALREADY_COMPLETED' });
      expect(mocks.queue.add).not.toHaveBeenCalled();
    });

    it('rejects an inactive session with UPLOAD_SESSION_NOT_ACTIVE', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(
        createSession({ status: UploadSessionStatus.Aborted }),
      );

      await expect(
        service.completeUpload(PUBLIC_ID, ledger, USER_ID),
      ).rejects.toBeInstanceOf(UploadSessionNotActiveException);
    });

    it('completes the multipart, advances the video and enqueues the job exactly once', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: '"etag-1"', sizeBytes: 2048 },
      ]);

      const result = await service.completeUpload(PUBLIC_ID, ledger, USER_ID);

      expect(mocks.storage.completeMultipartUpload).toHaveBeenCalledWith(
        SOURCE_KEY,
        UPLOAD_ID,
        [{ partNumber: 1, etag: '"etag-1"' }],
      );

      expect(mocks.queue.add).toHaveBeenCalledTimes(1);
      expect(mocks.queue.add).toHaveBeenCalledWith(VIDEO_PROCESSING_JOB, {
        videoId: VIDEO_ID,
        publicId: PUBLIC_ID,
        sourceKey: SOURCE_KEY,
        channelId: CHANNEL_ID,
      });

      expect(mocks.manager.update).toHaveBeenCalledWith(
        UploadPart,
        { upload_session_id: 'session-1', part_number: 1 },
        {
          status: UploadPartStatus.Uploaded,
          etag: '"etag-1"',
          size_bytes: 2048,
        },
      );
      expect(mocks.manager.update).toHaveBeenCalledWith(
        UploadSession,
        { id: 'session-1' },
        { status: UploadSessionStatus.Completed },
      );
      expect(mocks.manager.update).toHaveBeenCalledWith(
        Video,
        { id: VIDEO_ID },
        { status: VideoStatus.Processing, size_bytes: 2048 },
      );

      expect(result).toEqual({
        public_id: PUBLIC_ID,
        status: VideoStatus.Processing,
      });
    });

    it('accepts a ledger whose etags are quoted differently from the stored ones', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(createVideo());
      mocks.sessionRepository.findOne.mockResolvedValueOnce(createSession());
      mocks.storage.listParts.mockResolvedValueOnce([
        { partNumber: 1, etag: 'etag-1', sizeBytes: 1024 },
      ]);

      const result = await service.completeUpload(
        PUBLIC_ID,
        [{ part_number: 1, etag: '"etag-1"' }],
        USER_ID,
      );

      expect(result.status).toBe(VideoStatus.Processing);
    });
  });

  describe('mintPlaybackUrl', () => {
    it('signs a ready video inline by default', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ status: VideoStatus.Ready }),
      );

      const result = await service.mintPlaybackUrl(
        PUBLIC_ID,
        undefined,
        USER_ID,
      );

      expect(mocks.storage.signGetObject).toHaveBeenCalledWith(
        SOURCE_KEY,
        'inline',
      );
      expect(result.url).toBe('http://storage:9000/presigned-get');
      expect(result.expires_at).toBe(
        new Date('2026-12-13T13:00:00.000Z').toISOString(),
      );
    });

    it('signs the download variant when attachment is requested', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ status: VideoStatus.Ready }),
      );

      await service.mintPlaybackUrl(PUBLIC_ID, 'attachment', USER_ID);

      expect(mocks.storage.signGetObject).toHaveBeenCalledWith(
        SOURCE_KEY,
        'attachment',
      );
    });

    it('rejects a draft video with VIDEO_NOT_READY', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ status: VideoStatus.Draft }),
      );

      await expect(
        service.mintPlaybackUrl(PUBLIC_ID, undefined, USER_ID),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });

    it('rejects a processing video with VIDEO_NOT_READY', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ status: VideoStatus.Processing }),
      );

      await expect(
        service.mintPlaybackUrl(PUBLIC_ID, undefined, USER_ID),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });

    it('rejects a failed video with VIDEO_PROCESSING_FAILED', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({
          status: VideoStatus.Failed,
          failure_reason: 'ffprobe exited with code 1',
        }),
      );

      const error = await service
        .mintPlaybackUrl(PUBLIC_ID, undefined, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(VideoProcessingFailedException);
      expect(error).toMatchObject({
        errorCode: 'VIDEO_PROCESSING_FAILED',
        httpStatus: 409,
      });
    });

    it('maps a source object absent from storage to STORAGE_UNAVAILABLE', async () => {
      mocks.videoRepository.findOne.mockResolvedValueOnce(
        createVideo({ status: VideoStatus.Ready }),
      );
      mocks.storage.headObject.mockResolvedValueOnce(null);

      const error = await service
        .mintPlaybackUrl(PUBLIC_ID, undefined, USER_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorageUnavailableException);
      expect(error).toMatchObject({
        errorCode: 'STORAGE_UNAVAILABLE',
        httpStatus: 502,
        operation: 'HeadObject',
      });
      expect(mocks.storage.signGetObject).not.toHaveBeenCalled();
    });
  });
});
