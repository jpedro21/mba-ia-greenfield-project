import { writeFile } from 'node:fs/promises';
import type { StorageService } from '../../storage/storage.service';
import { BinaryExecutionError, runBinary } from './binary-runner.util';
import { ThumbnailService } from './thumbnail.service';

jest.mock('./binary-runner.util', () => {
  const actual = jest.requireActual<typeof import('./binary-runner.util')>(
    './binary-runner.util',
  );

  return { ...actual, runBinary: jest.fn() };
});

const mockRunBinary = runBinary as jest.MockedFunction<typeof runBinary>;

const CHANNEL_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const PUBLIC_ID = 'aB3xY7pQr9Zk';
const SOURCE_PATH = '/tmp/streamtube-source-test/source.mp4';
const THUMBNAIL_KEY = `videos/${CHANNEL_ID}/${PUBLIC_ID}/thumbnail.jpg`;

const JPEG_FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

interface StorageMock {
  buildThumbnailKey: jest.MockedFunction<
    (channelId: string, publicId: string) => string
  >;
  putObject: jest.MockedFunction<
    (key: string, body: Buffer, contentType: string) => Promise<void>
  >;
}

describe('ThumbnailService (unit)', () => {
  let storageService: StorageMock;
  let thumbnailService: ThumbnailService;

  beforeEach(() => {
    mockRunBinary.mockReset();
    storageService = {
      buildThumbnailKey: jest.fn().mockReturnValue(THUMBNAIL_KEY),
      putObject: jest.fn().mockResolvedValue(undefined),
    };
    thumbnailService = new ThumbnailService(
      storageService as unknown as StorageService,
    );
  });

  it('invokes ffmpeg with the source path and stores the frame under the declared key', async () => {
    // ffmpeg's real job is to write the frame; the mock writes it where the
    // service told it to, so the file the service reads is genuine.
    mockRunBinary.mockImplementationOnce(
      async (_binary: string, args: string[]) => {
        const framePath = args[args.length - 1];

        await writeFile(framePath, JPEG_FRAME);

        return '';
      },
    );

    const key = await thumbnailService.generateThumbnail(
      SOURCE_PATH,
      CHANNEL_ID,
      PUBLIC_ID,
      1,
    );

    expect(mockRunBinary).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-ss', '1', '-i', SOURCE_PATH, '-frames:v', '1']),
    );
    expect(key).toBe(THUMBNAIL_KEY);
    expect(storageService.putObject).toHaveBeenCalledWith(
      THUMBNAIL_KEY,
      expect.any(Buffer),
      'image/jpeg',
    );

    const storedFrame = storageService.putObject.mock.calls[0][1];

    expect(storedFrame.subarray(0, 3)).toEqual(JPEG_FRAME.subarray(0, 3));
  });

  it('seeks to the first frame when no offset is supplied', async () => {
    mockRunBinary.mockImplementationOnce(
      async (_binary: string, args: string[]) => {
        await writeFile(args[args.length - 1], JPEG_FRAME);

        return '';
      },
    );

    await thumbnailService.generateThumbnail(
      SOURCE_PATH,
      CHANNEL_ID,
      PUBLIC_ID,
    );

    expect(mockRunBinary).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-ss', '0']),
    );
  });

  it('propagates a non-zero ffmpeg exit carrying its stderr', async () => {
    mockRunBinary.mockRejectedValueOnce(
      new BinaryExecutionError(
        'ffmpeg',
        1,
        'Invalid data found when processing input',
      ),
    );

    const error = (await thumbnailService
      .generateThumbnail(SOURCE_PATH, CHANNEL_ID, PUBLIC_ID)
      .catch((caught: unknown) => caught)) as BinaryExecutionError;

    expect(error).toBeInstanceOf(BinaryExecutionError);
    expect(error.exitCode).toBe(1);
    expect(error.stderr).toBe('Invalid data found when processing input');

    // A failed extraction must not leave a partially written object behind.
    expect(storageService.putObject).not.toHaveBeenCalled();
  });
});
