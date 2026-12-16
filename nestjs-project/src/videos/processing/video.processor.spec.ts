import type { Job } from 'bullmq';
import type { Repository } from 'typeorm';
import {
  STALE_UPLOAD_SWEEP_JOB,
  VIDEO_PROCESSING_JOB,
} from '../../queue/queue.constants';
import type { VideoProcessingJobData } from '../../queue/queue.types';
import { Video, VideoStatus } from '../video.entity';
import type { FfprobeService } from './ffprobe.service';
import type { SourceFetcherService } from './source-fetcher.service';
import type { ThumbnailService } from './thumbnail.service';
import type { UploadSweeper } from './upload-sweeper.processor';
import { VideoProcessor } from './video.processor';

const VIDEO_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const PUBLIC_ID = 'aB3xY7pQr9Zk';
const CHANNEL_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SOURCE_KEY = `videos/${CHANNEL_ID}/${PUBLIC_ID}/source.mp4`;
const THUMBNAIL_KEY = `videos/${CHANNEL_ID}/${PUBLIC_ID}/thumbnail.jpg`;
const SOURCE_PATH = '/tmp/streamtube-source-unit/source.mp4';

const METADATA = {
  duration_seconds: 2,
  width: 320,
  height: 240,
  video_codec: 'mpeg4',
  audio_codec: 'aac',
};

type VideoUpdatePartial = Partial<Video> & { processed_at?: Date };

interface Mocks {
  videoRepository: {
    findOne: jest.MockedFunction<(options: object) => Promise<Video | null>>;
    update: jest.MockedFunction<
      (criteria: { id: string }, partial: VideoUpdatePartial) => Promise<void>
    >;
  };
  sourceFetcher: {
    fetchToTempFile: jest.MockedFunction<
      (
        sourceKey: string,
      ) => Promise<{ path: string; cleanup: () => Promise<void> }>
    >;
  };
  ffprobeService: {
    extractMetadata: jest.MockedFunction<
      (path: string) => Promise<typeof METADATA>
    >;
  };
  thumbnailService: {
    generateThumbnail: jest.MockedFunction<
      (
        sourcePath: string,
        channelId: string,
        publicId: string,
        seekSeconds?: number,
      ) => Promise<string>
    >;
  };
  uploadSweeper: {
    sweep: jest.MockedFunction<() => Promise<{ expiredSessions: number }>>;
  };
  cleanup: jest.MockedFunction<() => Promise<void>>;
}

function buildMocks(): Mocks {
  return {
    videoRepository: {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
    },
    sourceFetcher: {
      fetchToTempFile: jest.fn(),
    },
    ffprobeService: {
      extractMetadata: jest.fn().mockResolvedValue(METADATA),
    },
    thumbnailService: {
      generateThumbnail: jest.fn().mockResolvedValue(THUMBNAIL_KEY),
    },
    uploadSweeper: {
      sweep: jest.fn().mockResolvedValue({ expiredSessions: 0 }),
    },
    cleanup: jest.fn().mockResolvedValue(undefined),
  };
}

function createProcessor(mocks: Mocks): VideoProcessor {
  return new VideoProcessor(
    mocks.videoRepository as unknown as Repository<Video>,
    mocks.sourceFetcher as unknown as SourceFetcherService,
    mocks.ffprobeService as unknown as FfprobeService,
    mocks.thumbnailService as unknown as ThumbnailService,
    mocks.uploadSweeper as unknown as UploadSweeper,
  );
}

function createJob(overrides: Partial<Job> = {}): Job<VideoProcessingJobData> {
  return {
    name: VIDEO_PROCESSING_JOB,
    data: {
      videoId: VIDEO_ID,
      publicId: PUBLIC_ID,
      sourceKey: SOURCE_KEY,
      channelId: CHANNEL_ID,
    },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  } as Job<VideoProcessingJobData>;
}

function createVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: VIDEO_ID,
    public_id: PUBLIC_ID,
    channel_id: CHANNEL_ID,
    original_filename: 'clip.mp4',
    source_key: SOURCE_KEY,
    thumbnail_key: null,
    status: VideoStatus.Processing,
    size_bytes: 1024,
    duration_seconds: null,
    width: null,
    height: null,
    video_codec: null,
    audio_codec: null,
    failure_reason: null,
    processed_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as Video;
}

describe('VideoProcessor (unit)', () => {
  let mocks: Mocks;
  let processor: VideoProcessor;

  beforeEach(() => {
    mocks = buildMocks();
    processor = createProcessor(mocks);
    mocks.videoRepository.findOne.mockResolvedValue(createVideo());
    mocks.sourceFetcher.fetchToTempFile.mockResolvedValue({
      path: SOURCE_PATH,
      cleanup: mocks.cleanup,
    });
  });

  it('orchestrates fetch, metadata extraction and thumbnail in that order', async () => {
    await processor.process(createJob());

    expect(mocks.sourceFetcher.fetchToTempFile).toHaveBeenCalledWith(
      SOURCE_KEY,
    );
    expect(mocks.ffprobeService.extractMetadata).toHaveBeenCalledWith(
      SOURCE_PATH,
    );
    expect(mocks.thumbnailService.generateThumbnail).toHaveBeenCalledWith(
      SOURCE_PATH,
      CHANNEL_ID,
      PUBLIC_ID,
      1,
    );

    const callOrder = [
      mocks.sourceFetcher.fetchToTempFile,
      mocks.ffprobeService.extractMetadata,
      mocks.thumbnailService.generateThumbnail,
    ].map((mock) => mock.mock.invocationCallOrder[0]);

    expect(callOrder[0]).toBeLessThan(callOrder[1]);
    expect(callOrder[1]).toBeLessThan(callOrder[2]);
  });

  it('persists the metadata and transitions the video to ready', async () => {
    await processor.process(createJob());

    expect(mocks.videoRepository.update).toHaveBeenCalledWith(
      { id: VIDEO_ID },
      expect.objectContaining({
        status: VideoStatus.Ready,
        duration_seconds: METADATA.duration_seconds,
        width: METADATA.width,
        height: METADATA.height,
        video_codec: METADATA.video_codec,
        audio_codec: METADATA.audio_codec,
        thumbnail_key: THUMBNAIL_KEY,
        failure_reason: null,
      }),
    );

    const update = mocks.videoRepository.update.mock.calls[0][1];

    expect(update.processed_at).toBeInstanceOf(Date);
  });

  it('removes the temporary source copy once processing ends', async () => {
    await processor.process(createJob());

    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('removes the temporary source copy when processing fails', async () => {
    mocks.ffprobeService.extractMetadata.mockRejectedValueOnce(
      new Error('ffprobe exited with code 1: Invalid data found'),
    );

    await processor.process(createJob()).catch(() => undefined);

    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('leaves the video processing while retries remain', async () => {
    mocks.thumbnailService.generateThumbnail.mockRejectedValueOnce(
      new Error('ffmpeg exited with code 1: Conversion failed'),
    );

    const error = await processor
      .process(createJob({ attemptsMade: 0 }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(mocks.videoRepository.update).not.toHaveBeenCalledWith(
      { id: VIDEO_ID },
      expect.objectContaining({ status: VideoStatus.Failed }),
    );
  });

  it('records the observed error on the final attempt and fails the video', async () => {
    mocks.ffprobeService.extractMetadata.mockRejectedValueOnce(
      new Error('ffprobe exited with code 1: Invalid data found'),
    );

    // attemptsMade is incremented only after a failure, so 2 means this is the
    // third and last of attempts: 3.
    await processor
      .process(createJob({ attemptsMade: 2 }))
      .catch(() => undefined);

    expect(mocks.videoRepository.update).toHaveBeenCalledWith(
      { id: VIDEO_ID },
      {
        status: VideoStatus.Failed,
        failure_reason: 'ffprobe exited with code 1: Invalid data found',
      },
    );
  });

  it('is re-entrant over an already ready video', async () => {
    mocks.videoRepository.findOne.mockResolvedValue(
      createVideo({ status: VideoStatus.Ready }),
    );

    await processor.process(createJob());

    expect(mocks.sourceFetcher.fetchToTempFile).not.toHaveBeenCalled();
    expect(mocks.thumbnailService.generateThumbnail).not.toHaveBeenCalled();
    expect(mocks.videoRepository.update).not.toHaveBeenCalled();
  });

  it('is re-entrant over an already failed video', async () => {
    mocks.videoRepository.findOne.mockResolvedValue(
      createVideo({
        status: VideoStatus.Failed,
        failure_reason: 'earlier run',
      }),
    );

    await processor.process(createJob());

    expect(mocks.sourceFetcher.fetchToTempFile).not.toHaveBeenCalled();
    expect(mocks.videoRepository.update).not.toHaveBeenCalled();
  });

  it('fails loudly for a video that no longer exists', async () => {
    mocks.videoRepository.findOne.mockResolvedValue(null);

    const error = await processor
      .process(createJob())
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('no longer exists');
  });

  it('delegates the scheduled sweep job to the sweeper', async () => {
    await processor.process(
      createJob({ name: STALE_UPLOAD_SWEEP_JOB, data: {} } as Partial<Job>),
    );

    expect(mocks.uploadSweeper.sweep).toHaveBeenCalledTimes(1);
    expect(mocks.sourceFetcher.fetchToTempFile).not.toHaveBeenCalled();
  });

  it('rejects an unsupported job name instead of completing it silently', async () => {
    const error = await processor
      .process(createJob({ name: 'some-other-job' } as Partial<Job>))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('Unsupported job');
  });
});
