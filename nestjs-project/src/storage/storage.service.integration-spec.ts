import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const CHANNEL_ID = '7d6e5f4a-3b2c-4d1e-8f9a-0b1c2d3e4f50';
const PUBLIC_ID = 'itSourceKey1';
const ORIGINAL_FILENAME = 'integration-clip.mp4';
const PART_NUMBER = 1;
const BUCKET = process.env.S3_BUCKET ?? 'streamtube-videos';

/**
 * Presigned URLs must resolve from inside this container, so the public
 * endpoint is pointed at the Compose service name for the suite. In deployment
 * it stays the browser-facing endpoint (TD-02).
 */
const CONTAINER_REACHABLE_PUBLIC_ENDPOINT = 'http://storage:9000';

describe('StorageService (integration)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  let sourceKey: string;
  let cleanupClient: S3Client;

  beforeAll(async () => {
    process.env.S3_ENDPOINT_PUBLIC = CONTAINER_REACHABLE_PUBLIC_ENDPOINT;

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();

    storageService = moduleRef.get(StorageService);
    // Runs StorageService.onModuleInit — the bucket bootstrap under test.
    await moduleRef.init();

    sourceKey = storageService.buildSourceKey(
      CHANNEL_ID,
      PUBLIC_ID,
      ORIGINAL_FILENAME,
    );

    cleanupClient = new S3Client({
      endpoint: process.env.S3_ENDPOINT_INTERNAL ?? 'http://storage:9000',
      region: process.env.S3_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'streamtube',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'streamtube',
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  });

  afterAll(async () => {
    await cleanupClient
      .send(new DeleteObjectCommand({ Bucket: BUCKET, Key: sourceKey }))
      .catch(() => undefined);

    cleanupClient.destroy();
    await moduleRef.close();
    delete process.env.S3_ENDPOINT_PUBLIC;
  });

  /** Opens a multipart upload, PUTs one part through its presigned URL. */
  async function uploadSinglePart(
    payload: Buffer,
    expectedKey = sourceKey,
  ): Promise<{ uploadId: string; etag: string }> {
    const uploadId = await storageService.createMultipartUpload(expectedKey);
    const { url } = await storageService.signUploadPart(
      expectedKey,
      uploadId,
      PART_NUMBER,
    );
    const put = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(payload),
    });

    expect(put.status).toBe(200);

    return { uploadId, etag: put.headers.get('etag') as string };
  }

  it('leaves the configured bucket writable after the boot bootstrap', async () => {
    // A missing bucket surfaces here as STORAGE_UNAVAILABLE on CreateMultipartUpload.
    const uploadId = await storageService.createMultipartUpload(sourceKey);

    expect(typeof uploadId).toBe('string');
    expect(uploadId.length).toBeGreaterThan(0);

    await storageService.abortMultipartUpload(sourceKey, uploadId);
  });

  it('boots even when the runtime refuses the AbortIncompleteMultipartUpload rule', () => {
    // MinIO-family storage (TD-01) rejects that lifecycle action, so the
    // bootstrap treats it as best-effort and must not make boot fail: reaching
    // this assertion at all proves onModuleInit resolved rather than threw.
    // Abandoned parts are reclaimed by the stale-upload sweep (TD-13) instead.
    expect(moduleRef.get(StorageService)).toBeInstanceOf(StorageService);
  });

  it('runs a CreateMultipartUpload -> ListParts -> CompleteMultipartUpload cycle', async () => {
    const payload = Buffer.from('streamtube integration payload');
    const { uploadId, etag } = await uploadSinglePart(payload);

    expect(etag).toBeTruthy();

    const parts = await storageService.listParts(sourceKey, uploadId);

    expect(parts).toHaveLength(1);
    expect(parts[0].partNumber).toBe(PART_NUMBER);
    expect(parts[0].sizeBytes).toBe(payload.byteLength);

    await storageService.completeMultipartUpload(sourceKey, uploadId, [
      { partNumber: PART_NUMBER, etag },
    ]);

    const object = await storageService.headObject(sourceKey);

    expect(object).not.toBeNull();
    expect(object?.sizeBytes).toBe(payload.byteLength);
  });

  it('aborts an in-progress multipart upload so its parts are reclaimed', async () => {
    const uploadId = await storageService.createMultipartUpload(sourceKey);

    await storageService.abortMultipartUpload(sourceKey, uploadId);

    await expect(
      storageService.listParts(sourceKey, uploadId),
    ).rejects.toMatchObject({ errorCode: 'STORAGE_UNAVAILABLE' });
  });

  it('serves a presigned GetObject URL with 206 Partial Content for a Range request', async () => {
    const payload = Buffer.from('0123456789abcdefghij');
    const { uploadId, etag } = await uploadSinglePart(payload);

    await storageService.completeMultipartUpload(sourceKey, uploadId, [
      { partNumber: PART_NUMBER, etag },
    ]);

    const signed = await storageService.signGetObject(sourceKey);
    const ranged = await fetch(signed.url, { headers: { Range: 'bytes=0-4' } });

    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(
      `bytes 0-4/${payload.byteLength}`,
    );
    expect(await ranged.text()).toBe('01234');
  });

  it('signs the download variant with a Content-Disposition of attachment', async () => {
    const payload = Buffer.from('download me');
    const { uploadId, etag } = await uploadSinglePart(payload);

    await storageService.completeMultipartUpload(sourceKey, uploadId, [
      { partNumber: PART_NUMBER, etag },
    ]);

    const signed = await storageService.signGetObject(sourceKey, 'attachment');
    const fetched = await fetch(signed.url);

    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-disposition')).toContain('attachment');
  });
});
