import { StorageService } from './storage.service';
import { StorageUnavailableException } from './storage.exceptions';

const CHANNEL_ID = '2f1c0f0e-6a1b-4c1d-9f2e-1a2b3c4d5e6f';
const PUBLIC_ID = 'aB3xY7pQr9Zk';

function createStorageService(): StorageService {
  return new StorageService({
    endpointInternal: 'http://storage:9000',
    endpointPublic: 'http://localhost:9000',
    accessKey: 'access',
    secretKey: 'secret',
    bucket: 'streamtube-videos',
    region: 'us-east-1',
    forcePathStyle: true,
  });
}

describe('StorageService (unit)', () => {
  let storageService: StorageService;

  beforeEach(() => {
    storageService = createStorageService();
  });

  describe('buildSourceKey', () => {
    it('builds the declared layout and preserves the filename extension', () => {
      expect(
        storageService.buildSourceKey(
          CHANNEL_ID,
          PUBLIC_ID,
          'holiday-clip.mp4',
        ),
      ).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source.mp4`);
    });

    it('preserves the extension case as it appears in the filename', () => {
      expect(
        storageService.buildSourceKey(CHANNEL_ID, PUBLIC_ID, 'CLIP.MP4'),
      ).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source.MP4`);
    });

    it('uses only the last extension of a multi-dot filename', () => {
      expect(
        storageService.buildSourceKey(CHANNEL_ID, PUBLIC_ID, 'archive.tar.gz'),
      ).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source.gz`);
    });

    it('omits the extension when the filename has none', () => {
      expect(
        storageService.buildSourceKey(CHANNEL_ID, PUBLIC_ID, 'no-extension'),
      ).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source`);
    });

    it('omits the extension when the filename ends with a bare dot', () => {
      expect(
        storageService.buildSourceKey(CHANNEL_ID, PUBLIC_ID, 'trailing.'),
      ).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source`);
    });

    it('strips characters that are unsafe in an object key', () => {
      const key = storageService.buildSourceKey(
        CHANNEL_ID,
        PUBLIC_ID,
        'weird.m p 4',
      );

      expect(key).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source.mp4`);
    });

    it('never lets a hostile filename escape the declared prefix', () => {
      const key = storageService.buildSourceKey(
        CHANNEL_ID,
        PUBLIC_ID,
        '../../etc/passwd.mp4',
      );

      expect(key).toBe(`videos/${CHANNEL_ID}/${PUBLIC_ID}/source.mp4`);
      expect(key.startsWith('videos/')).toBe(true);
      expect(key).not.toContain('..');
    });
  });

  describe('buildThumbnailKey', () => {
    it('builds the declared thumbnail layout', () => {
      expect(storageService.buildThumbnailKey(CHANNEL_ID, PUBLIC_ID)).toBe(
        `videos/${CHANNEL_ID}/${PUBLIC_ID}/thumbnail.jpg`,
      );
    });
  });

  describe('error mapping', () => {
    it('maps a failing object operation to STORAGE_UNAVAILABLE with 502', async () => {
      // Point the internal client at a host that cannot answer.
      const unreachable = new StorageService({
        endpointInternal: 'http://127.0.0.1:1',
        endpointPublic: 'http://127.0.0.1:1',
        accessKey: 'access',
        secretKey: 'secret',
        bucket: 'streamtube-videos',
        region: 'us-east-1',
        forcePathStyle: true,
      });

      const error = await unreachable
        .createMultipartUpload('videos/x/y/source.mp4')
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorageUnavailableException);
      expect(error).toMatchObject({
        errorCode: 'STORAGE_UNAVAILABLE',
        httpStatus: 502,
        operation: 'CreateMultipartUpload',
      });
    });
  });
});
