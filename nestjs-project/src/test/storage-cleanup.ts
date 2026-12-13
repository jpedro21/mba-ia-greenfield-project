import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Test-only cleanup: removes objects the integration suites wrote into the
 * shared Compose bucket. Constructed straight from the environment so it never
 * depends on the application's configuration wiring.
 */
export async function deleteStorageObjects(keys: string[]): Promise<void> {
  if (keys.length === 0) return;

  const client = new S3Client({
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

  try {
    for (const key of keys) {
      await client
        .send(
          new DeleteObjectCommand({
            Bucket: process.env.S3_BUCKET ?? 'streamtube-videos',
            Key: key,
          }),
        )
        .catch(() => undefined);
    }
  } finally {
    client.destroy();
  }
}
