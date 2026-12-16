import { FindOperator } from 'typeorm';
import type { FindManyOptions, Repository } from 'typeorm';
import type { DataSource } from 'typeorm';
import { StorageUnavailableException } from '../../storage/storage.exceptions';
import type { StorageService } from '../../storage/storage.service';
import { UploadSession, UploadSessionStatus } from '../upload-session.entity';
import { Video, VideoStatus } from '../video.entity';
import { STALE_UPLOAD_FAILURE_REASON } from './processing.constants';
import { UploadSweeper } from './upload-sweeper.processor';

const VIDEO_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const SESSION_ID = 'session-expired-1';
const SOURCE_KEY = 'videos/channel-1/publicId1/source.mp4';
const UPLOAD_ID = 'multipart-upload-id';

type EntityCtor = typeof UploadSession | typeof Video;
type UpdateArgs = [
  entity: EntityCtor,
  criteria: Record<string, unknown>,
  values: Record<string, unknown>,
];
type TransactionUpdate = jest.MockedFunction<
  (...args: UpdateArgs) => Promise<void>
>;

interface Mocks {
  manager: { update: TransactionUpdate };
  dataSource: {
    transaction: jest.MockedFunction<
      (callback: (manager: { update: TransactionUpdate }) => unknown) => unknown
    >;
  };
  storageService: {
    abortMultipartUpload: jest.MockedFunction<
      (key: string, uploadId: string) => Promise<void>
    >;
  };
  sessionRepository: {
    find: jest.MockedFunction<
      (options?: FindManyOptions<UploadSession>) => Promise<UploadSession[]>
    >;
  };
}

function buildMocks(): Mocks {
  return {
    manager: { update: jest.fn().mockResolvedValue(undefined) },
    dataSource: {
      transaction: jest.fn(
        (callback: (manager: { update: TransactionUpdate }) => unknown) =>
          callback({ update: jest.fn().mockResolvedValue(undefined) }),
      ),
    },
    storageService: {
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    },
    sessionRepository: { find: jest.fn().mockResolvedValue([]) },
  };
}

function createSweeper(mocks: Mocks): UploadSweeper {
  return new UploadSweeper(
    mocks.dataSource as unknown as DataSource,
    mocks.storageService as unknown as StorageService,
    mocks.sessionRepository as unknown as Repository<UploadSession>,
  );
}

function expiredSession(): UploadSession {
  return {
    id: SESSION_ID,
    video_id: VIDEO_ID,
    upload_id: UPLOAD_ID,
    object_key: SOURCE_KEY,
    part_size: 67108864,
    status: UploadSessionStatus.Uploading,
    expires_at: new Date('2020-01-01T00:00:00.000Z'),
    created_at: new Date('2020-01-01T00:00:00.000Z'),
    updated_at: new Date('2020-01-01T00:00:00.000Z'),
  } as UploadSession;
}

describe('UploadSweeper (unit)', () => {
  let mocks: Mocks;
  let sweeper: UploadSweeper;
  let transactionUpdate: TransactionUpdate;

  beforeEach(() => {
    mocks = buildMocks();
    transactionUpdate = jest.fn().mockResolvedValue(undefined);
    mocks.dataSource.transaction.mockImplementation(
      (callback: (manager: { update: TransactionUpdate }) => unknown) =>
        callback({ update: transactionUpdate }),
    );
    sweeper = createSweeper(mocks);
  });

  it('selects only uploading sessions whose deadline has passed', async () => {
    await sweeper.sweep();

    const criteria = mocks.sessionRepository.find.mock.calls[0][0];

    expect(criteria?.where).toMatchObject({
      status: UploadSessionStatus.Uploading,
    });
    expect(
      (criteria?.where as { expires_at: unknown } | undefined)?.expires_at,
    ).toBeInstanceOf(FindOperator);
  });

  it('aborts the multipart upload, expires the session and fails the abandoned draft', async () => {
    mocks.sessionRepository.find.mockResolvedValueOnce([expiredSession()]);

    const result = await sweeper.sweep();

    expect(mocks.storageService.abortMultipartUpload).toHaveBeenCalledWith(
      SOURCE_KEY,
      UPLOAD_ID,
    );

    expect(transactionUpdate).toHaveBeenCalledWith(
      UploadSession,
      { id: SESSION_ID },
      { status: UploadSessionStatus.Expired },
    );

    const videoUpdate = transactionUpdate.mock.calls.find(
      (call) => call[0] === Video,
    );

    expect(videoUpdate?.[1]).toEqual({
      id: VIDEO_ID,
      status: VideoStatus.Draft,
    });
    expect(videoUpdate?.[2]).toEqual({
      status: VideoStatus.Failed,
      failure_reason: STALE_UPLOAD_FAILURE_REASON,
    });

    expect(result).toEqual({ expiredSessions: 1, skippedSessions: 0 });
  });

  it('never fails a video that already moved past draft', async () => {
    mocks.sessionRepository.find.mockResolvedValueOnce([expiredSession()]);

    await sweeper.sweep();

    // The transition is scoped to draft videos, so a completing upload racing
    // the sweep cannot be failed retroactively.
    const videoUpdate = transactionUpdate.mock.calls.find(
      (call) => call[0] === Video,
    );

    expect(videoUpdate?.[1]).toEqual({
      id: VIDEO_ID,
      status: VideoStatus.Draft,
    });
  });

  it('skips a session whose abort fails, leaving it for the next sweep', async () => {
    mocks.sessionRepository.find.mockResolvedValueOnce([expiredSession()]);
    mocks.storageService.abortMultipartUpload.mockRejectedValueOnce(
      new StorageUnavailableException('AbortMultipartUpload'),
    );

    const result = await sweeper.sweep();

    // Expiring the session while the parts are still held would leak them.
    expect(transactionUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ expiredSessions: 0, skippedSessions: 1 });
  });

  it('does nothing when no session is past its deadline', async () => {
    const result = await sweeper.sweep();

    expect(mocks.storageService.abortMultipartUpload).not.toHaveBeenCalled();
    expect(transactionUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ expiredSessions: 0, skippedSessions: 0 });
  });
});
