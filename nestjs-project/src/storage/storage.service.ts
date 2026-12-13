import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { createWriteStream } from 'node:fs';
import { extname } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  UploadPartCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import storageConfig from '../config/storage.config';
import {
  ABORT_INCOMPLETE_MULTIPART_DAYS,
  ABORT_INCOMPLETE_MULTIPART_RULE_ID,
  OBJECT_KEY_NAMESPACE,
  SIGNED_URL_TTL_SECONDS,
} from './storage.constants';
import { StorageUnavailableException } from './storage.exceptions';
import { isNotFoundError } from './storage.util';

export interface StoragePart {
  partNumber: number;
  etag: string;
  sizeBytes: number | null;
}

export interface CompletedStoragePart {
  partNumber: number;
  etag: string;
}

export interface SignedStorageUrl {
  url: string;
  expiresAt: Date;
}

export type DownloadDisposition = 'inline' | 'attachment';

export type StorageOperation =
  | 'HeadBucket'
  | 'CreateBucket'
  | 'CreateMultipartUpload'
  | 'ListParts'
  | 'CompleteMultipartUpload'
  | 'AbortMultipartUpload'
  | 'HeadObject'
  | 'PutObject'
  | 'GetObject'
  | 'GetSignedUrl';

const BUCKET_ALREADY_PRESENT_ERROR_NAMES = new Set([
  'BucketAlreadyExists',
  'BucketAlreadyOwnedByYou',
]);
const MAX_EXTENSION_LENGTH = 12;

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly internalClient: S3Client;
  private readonly signingClient: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    const shared = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      // S3-compatible servers such as MinIO reject the checksum parameters that
      // the SDK's default WHEN_SUPPORTED setting adds to multipart requests and
      // presigned URLs, so both are pinned to WHEN_REQUIRED (TD-02).
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };

    this.internalClient = new S3Client({
      ...shared,
      endpoint: config.endpointInternal,
    });
    this.signingClient = new S3Client({
      ...shared,
      endpoint: config.endpointPublic,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
    await this.ensureAbortIncompleteMultipartRule();
  }

  /**
   * Declared key layout: `videos/{channelId}/{publicId}/source.{ext}` (TD-02).
   * A filename without an extension yields a key without one.
   */
  buildSourceKey(
    channelId: string,
    publicId: string,
    originalFilename: string,
  ): string {
    const extension = extractExtension(originalFilename);
    const base = `${OBJECT_KEY_NAMESPACE}/${channelId}/${publicId}/source`;

    return extension ? `${base}.${extension}` : base;
  }

  /** Declared thumbnail key: `videos/{channelId}/{publicId}/thumbnail.jpg` (TD-02). */
  buildThumbnailKey(channelId: string, publicId: string): string {
    return `${OBJECT_KEY_NAMESPACE}/${channelId}/${publicId}/thumbnail.jpg`;
  }

  async createMultipartUpload(
    key: string,
    contentType?: string,
  ): Promise<string> {
    const response = await this.run('CreateMultipartUpload', () =>
      this.internalClient.send(
        new CreateMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          ...(contentType ? { ContentType: contentType } : {}),
        }),
      ),
    );

    if (!response.UploadId) {
      throw new StorageUnavailableException('CreateMultipartUpload');
    }

    return response.UploadId;
  }

  /** Reads every part storage holds for an upload, paginating past 1000. */
  async listParts(key: string, uploadId: string): Promise<StoragePart[]> {
    const parts: StoragePart[] = [];
    let partNumberMarker: string | undefined;

    for (;;) {
      const response = await this.run('ListParts', () =>
        this.internalClient.send(
          new ListPartsCommand({
            Bucket: this.config.bucket,
            Key: key,
            UploadId: uploadId,
            ...(partNumberMarker ? { PartNumberMarker: partNumberMarker } : {}),
          }),
        ),
      );

      for (const part of response.Parts ?? []) {
        if (part.PartNumber === undefined) continue;

        parts.push({
          partNumber: part.PartNumber,
          etag: part.ETag ?? '',
          sizeBytes: part.Size ?? null,
        });
      }

      if (!response.IsTruncated || !response.NextPartNumberMarker) break;

      partNumberMarker = response.NextPartNumberMarker;
    }

    return parts;
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedStoragePart[],
  ): Promise<void> {
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);

    await this.run('CompleteMultipartUpload', () =>
      this.internalClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: ordered.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
      ),
    );
  }

  /** Idempotent — aborting an upload storage no longer holds is not a failure. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.internalClient.send(
        new AbortMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (error) {
      if (isNotFoundError(error)) return;

      throw new StorageUnavailableException('AbortMultipartUpload');
    }
  }

  /** `null` when the object is absent; any other failure is storage unavailability. */
  async headObject(key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const response = await this.internalClient.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );

      return { sizeBytes: response.ContentLength ?? 0 };
    } catch (error) {
      if (isNotFoundError(error)) return null;

      throw new StorageUnavailableException('HeadObject');
    }
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.run('PutObject', () =>
      this.internalClient.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      ),
    );
  }

  /** Streams an object into a local path — the worker's only read of the source. */
  async downloadToFile(key: string, destinationPath: string): Promise<void> {
    try {
      const response = await this.internalClient.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );
      const body = response.Body as Readable | undefined;

      if (!body) throw new StorageUnavailableException('GetObject');

      await pipeline(body, createWriteStream(destinationPath));
    } catch (error) {
      if (error instanceof StorageUnavailableException) throw error;

      throw new StorageUnavailableException('GetObject');
    }
  }

  async signUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    ttlSeconds: number = SIGNED_URL_TTL_SECONDS,
  ): Promise<SignedStorageUrl> {
    const url = await this.run('GetSignedUrl', () =>
      getSignedUrl(
        this.signingClient,
        new UploadPartCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn: ttlSeconds },
      ),
    );

    return { url, expiresAt: expiresAtFrom(ttlSeconds) };
  }

  async signGetObject(
    key: string,
    disposition: DownloadDisposition = 'inline',
    ttlSeconds: number = SIGNED_URL_TTL_SECONDS,
  ): Promise<SignedStorageUrl> {
    const url = await this.run('GetSignedUrl', () =>
      getSignedUrl(
        this.signingClient,
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          ...(disposition === 'attachment'
            ? { ResponseContentDisposition: 'attachment' }
            : {}),
        }),
        { expiresIn: ttlSeconds },
      ),
    );

    return { url, expiresAt: expiresAtFrom(ttlSeconds) };
  }

  private async ensureBucket(): Promise<void> {
    try {
      await this.internalClient.send(
        new HeadBucketCommand({ Bucket: this.config.bucket }),
      );

      return;
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw new StorageUnavailableException('HeadBucket');
      }
    }

    try {
      await this.internalClient.send(
        new CreateBucketCommand({ Bucket: this.config.bucket }),
      );
    } catch (error) {
      const name = (error as { name?: string })?.name ?? '';

      if (!BUCKET_ALREADY_PRESENT_ERROR_NAMES.has(name)) {
        throw new StorageUnavailableException('CreateBucket');
      }
    }
  }

  /**
   * Orphaned parts are reclaimed automatically where the runtime implements the
   * rule. MinIO-family servers (TD-01) reject `AbortIncompleteMultipartUpload`,
   * so a refusal is logged rather than made fatal — the stale-upload sweep
   * (TD-13) is what actually reclaims abandoned uploads here.
   */
  private async ensureAbortIncompleteMultipartRule(): Promise<void> {
    try {
      await this.internalClient.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: this.config.bucket,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: ABORT_INCOMPLETE_MULTIPART_RULE_ID,
                Status: 'Enabled',
                Filter: { Prefix: `${OBJECT_KEY_NAMESPACE}/` },
                AbortIncompleteMultipartUpload: {
                  DaysAfterInitiation: ABORT_INCOMPLETE_MULTIPART_DAYS,
                },
              },
            ],
          },
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Object storage refused the "${ABORT_INCOMPLETE_MULTIPART_RULE_ID}" lifecycle rule (${
          (error as { name?: string })?.name ?? 'unknown error'
        }); abandoned multipart parts are reclaimed by the stale-upload sweep.`,
      );
    }
  }

  private async run<T>(
    operation: StorageOperation,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      this.logger.error(
        `${operation} failed: ${
          (error as { name?: string })?.name ?? 'unknown error'
        }`,
      );

      throw new StorageUnavailableException(operation);
    }
  }
}

function expiresAtFrom(ttlSeconds: number): Date {
  return new Date(Date.now() + ttlSeconds * 1000);
}

function extractExtension(originalFilename: string): string {
  return extname(originalFilename)
    .slice(1)
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, MAX_EXTENSION_LENGTH);
}
