import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import storageConfig from '../../config/storage.config';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import { createFixtureClip } from '../../test/video-fixture';
import { ThumbnailService } from './thumbnail.service';

const CHANNEL_ID = '7d6e5f4a-3b2c-4d1e-8f9a-0b1c2d3e4f50';
const PUBLIC_ID = 'itThumbKey12';
const ABSENT_PUBLIC_ID = 'itAbsentKe12';

/** Presigned URLs must resolve from inside this container (TD-02). */
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';

describe('ThumbnailService (integration)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  let thumbnailService: ThumbnailService;

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();

    await moduleRef.init();

    storageService = moduleRef.get(StorageService);
    thumbnailService = new ThumbnailService(storageService);
  });

  afterAll(async () => {
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
  });

  it('stores a real JPEG at the declared thumbnail key', async () => {
    const fixture = await createFixtureClip({ withAudio: false });

    try {
      const thumbnailKey = await thumbnailService.generateThumbnail(
        fixture.path,
        CHANNEL_ID,
        PUBLIC_ID,
      );

      expect(thumbnailKey).toBe(
        `videos/${CHANNEL_ID}/${PUBLIC_ID}/thumbnail.jpg`,
      );

      const stored = await storageService.headObject(thumbnailKey);

      expect(stored).not.toBeNull();
      expect(stored?.sizeBytes).toBeGreaterThan(0);

      // Fetched back, the object is genuinely a JPEG — the frame was produced
      // rather than an empty file written.
      const signed = await storageService.signGetObject(thumbnailKey);
      const fetched = await fetch(signed.url);
      const bytes = new Uint8Array(await fetched.arrayBuffer());

      expect(fetched.status).toBe(200);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      expect(bytes[2]).toBe(0xff);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails on a non-media input and stores no thumbnail object', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'streamtube-not-media-'));

    try {
      const notMediaPath = join(directory, 'clip.mp4');
      await writeFile(notMediaPath, 'this is definitely not a video');

      // A distinct public id, so the object this test asserts on cannot be one
      // an earlier test legitimately wrote.
      const error = await thumbnailService
        .generateThumbnail(notMediaPath, CHANNEL_ID, ABSENT_PUBLIC_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('ffmpeg');

      const thumbnailKey = storageService.buildThumbnailKey(
        CHANNEL_ID,
        ABSENT_PUBLIC_ID,
      );
      const stored = await storageService.headObject(thumbnailKey);

      // Nothing is published for a video whose frame could not be extracted.
      expect(stored).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
