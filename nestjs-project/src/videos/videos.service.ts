import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { ChannelsService } from '../channels/channels.service';
import type { Channel } from '../channels/entities/channel.entity';
import {
  VIDEO_PROCESSING_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import type { VideoProcessingJobData } from '../queue/queue.types';
import {
  StorageService,
  type DownloadDisposition,
} from '../storage/storage.service';
import { StorageUnavailableException } from '../storage/storage.exceptions';
import { normalizeEtag } from '../storage/storage.util';
import type { CreateVideoDto } from './dto/create-video.dto';
import type { CompleteUploadPartDto } from './dto/complete-upload.dto';
import { generatePublicId } from './public-id.util';
import { UploadPart, UploadPartStatus } from './upload-part.entity';
import { UploadSession, UploadSessionStatus } from './upload-session.entity';
import { Video, VideoStatus } from './video.entity';
import {
  MAX_FILE_SIZE_BYTES,
  PART_SIZE_BYTES,
  UPLOAD_SESSION_TTL_HOURS,
} from './videos.constants';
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
import type {
  CompleteUploadResponse,
  CreateDraftUploadResponse,
  MintedPartUrlsResponse,
  PlaybackUrlResponse,
  UploadSessionPartResponse,
  UploadSessionResponse,
  VideoStatusResponse,
} from './videos.types';

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

@Injectable()
export class VideosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly channelsService: ChannelsService,
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(UploadSession)
    private readonly uploadSessionRepository: Repository<UploadSession>,
    @InjectRepository(UploadPart)
    private readonly uploadPartRepository: Repository<UploadPart>,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoProcessingQueue: Queue<VideoProcessingJobData>,
  ) {}

  /**
   * Pre-registers the video as a draft and opens the multipart upload before a
   * single byte arrives (TD-04, TD-05, TD-06).
   */
  async createDraftUpload(
    dto: CreateVideoDto,
    userId: string,
  ): Promise<CreateDraftUploadResponse> {
    if (dto.size_bytes > MAX_FILE_SIZE_BYTES) {
      throw new FileSizeExceedsLimitException();
    }

    const channel = await this.requireCallerChannel(userId);
    const publicId = await this.reservePublicId();
    const sourceKey = this.storageService.buildSourceKey(
      channel.id,
      publicId,
      dto.original_filename,
    );
    const uploadId = await this.storageService.createMultipartUpload(
      sourceKey,
      dto.mime_type,
    );
    const expiresAt = new Date(
      Date.now() + UPLOAD_SESSION_TTL_HOURS * MILLISECONDS_PER_HOUR,
    );

    // The multipart upload is opened before the rows are written: a storage
    // failure here leaves neither a Video nor an UploadSession behind.
    const { video, session } = await this.dataSource.transaction(
      async (manager) => {
        const savedVideo = await manager.save(
          manager.create(Video, {
            public_id: publicId,
            channel_id: channel.id,
            original_filename: dto.original_filename,
            source_key: sourceKey,
            status: VideoStatus.Draft,
            size_bytes: dto.size_bytes,
          }),
        );

        const savedSession = await manager.save(
          manager.create(UploadSession, {
            video_id: savedVideo.id,
            upload_id: uploadId,
            object_key: sourceKey,
            part_size: PART_SIZE_BYTES,
            status: UploadSessionStatus.Uploading,
            expires_at: expiresAt,
          }),
        );

        return { video: savedVideo, session: savedSession };
      },
    );

    return {
      public_id: video.public_id,
      status: video.status,
      upload_id: session.upload_id,
      part_size: session.part_size,
      expires_at: session.expires_at.toISOString(),
    };
  }

  /**
   * The ownership check every other endpoint of this phase reuses (TD-10).
   * Returns the video so callers do not re-read it.
   */
  async assertOwnedByUser(publicId: string, userId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { public_id: publicId },
    });

    if (!video) throw new VideoNotFoundException();

    const channel = await this.requireCallerChannel(userId);

    if (video.channel_id !== channel.id) throw new VideoNotOwnerException();

    return video;
  }

  async findByPublicId(
    publicId: string,
    userId: string,
  ): Promise<VideoStatusResponse> {
    const video = await this.assertOwnedByUser(publicId, userId);

    return toStatusResponse(video);
  }

  /** Reports what storage already holds so a 10 GB upload can resume (TD-05). */
  async getUploadSession(
    publicId: string,
    userId: string,
  ): Promise<UploadSessionResponse> {
    const video = await this.assertOwnedByUser(publicId, userId);
    const session = await this.requireSession(video.id);

    // Storage is authoritative for what actually landed; the ledger explains
    // reservations that never arrived (TD-05, TD-06).
    const storageParts = await this.storageService.listParts(
      session.object_key,
      session.upload_id,
    );
    const ledgerParts = await this.uploadPartRepository.find({
      where: { upload_session_id: session.id },
      order: { part_number: 'ASC' },
    });

    return {
      status: session.status,
      part_size: session.part_size,
      expires_at: session.expires_at.toISOString(),
      parts: mergeParts(storageParts, ledgerParts),
    };
  }

  /** Mints one presigned UploadPart URL per requested part (TD-04, TD-02). */
  async mintPartUrls(
    publicId: string,
    partNumbers: number[],
    userId: string,
  ): Promise<MintedPartUrlsResponse> {
    const video = await this.assertOwnedByUser(publicId, userId);
    const session = await this.requireSession(video.id);

    this.assertSessionActive(session);

    const known = await this.uploadPartRepository.find({
      where: {
        upload_session_id: session.id,
        part_number: In(partNumbers),
      },
    });
    const reservedNumbers = new Set(known.map((part) => part.part_number));
    const unreserved = partNumbers.filter(
      (partNumber) => !reservedNumbers.has(partNumber),
    );

    if (unreserved.length > 0) {
      await this.uploadPartRepository.save(
        unreserved.map((partNumber) =>
          this.uploadPartRepository.create({
            upload_session_id: session.id,
            part_number: partNumber,
            status: UploadPartStatus.Pending,
          }),
        ),
      );
    }

    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => {
        const signed = await this.storageService.signUploadPart(
          session.object_key,
          session.upload_id,
          partNumber,
        );

        return {
          part_number: partNumber,
          url: signed.url,
          expires_at: signed.expiresAt.toISOString(),
        };
      }),
    );

    return { parts };
  }

  /**
   * Finalizes the multipart upload, advances the video to `processing`, and
   * publishes the processing job (TD-06).
   */
  async completeUpload(
    publicId: string,
    reportedParts: CompleteUploadPartDto[],
    userId: string,
  ): Promise<CompleteUploadResponse> {
    const video = await this.assertOwnedByUser(publicId, userId);
    const session = await this.requireSession(video.id);

    this.assertSessionActive(session);

    // The client's ledger is verified against storage rather than trusted (TD-06).
    const storageParts = await this.storageService.listParts(
      session.object_key,
      session.upload_id,
    );

    if (!partsMatchStorage(storageParts, reportedParts)) {
      throw new UploadPartsMismatchException();
    }

    await this.storageService.completeMultipartUpload(
      session.object_key,
      session.upload_id,
      storageParts.map((part) => ({
        partNumber: part.partNumber,
        etag: part.etag,
      })),
    );

    const reconciledSize = storageParts.reduce(
      (total, part) => total + (part.sizeBytes ?? 0),
      0,
    );

    await this.dataSource.transaction(async (manager) => {
      for (const part of storageParts) {
        await manager.update(
          UploadPart,
          {
            upload_session_id: session.id,
            part_number: part.partNumber,
          },
          {
            status: UploadPartStatus.Uploaded,
            etag: part.etag,
            size_bytes: part.sizeBytes,
          },
        );
      }

      await manager.update(
        UploadSession,
        { id: session.id },
        { status: UploadSessionStatus.Completed },
      );
      await manager.update(
        Video,
        { id: video.id },
        { status: VideoStatus.Processing, size_bytes: reconciledSize },
      );
    });

    const jobData: VideoProcessingJobData = {
      videoId: video.id,
      publicId: video.public_id,
      sourceKey: session.object_key,
      channelId: video.channel_id,
    };

    await this.videoProcessingQueue.add(VIDEO_PROCESSING_JOB, jobData);

    return { public_id: video.public_id, status: VideoStatus.Processing };
  }

  /** One signing operation behind both ranged streaming and download (TD-09). */
  async mintPlaybackUrl(
    publicId: string,
    disposition: DownloadDisposition | undefined,
    userId: string,
  ): Promise<PlaybackUrlResponse> {
    const video = await this.assertOwnedByUser(publicId, userId);

    if (
      video.status === VideoStatus.Draft ||
      video.status === VideoStatus.Processing
    ) {
      throw new VideoNotReadyException();
    }

    if (video.status === VideoStatus.Failed) {
      throw new VideoProcessingFailedException();
    }

    const object = await this.storageService.headObject(video.source_key);

    if (!object) throw new StorageUnavailableException('HeadObject');

    const signed = await this.storageService.signGetObject(
      video.source_key,
      disposition ?? 'inline',
    );

    return { url: signed.url, expires_at: signed.expiresAt.toISOString() };
  }

  private async requireCallerChannel(userId: string): Promise<Channel> {
    const channel = await this.channelsService.findByUserId(userId);

    if (!channel) throw new ChannelNotFoundException();

    return channel;
  }

  private async requireSession(videoId: string): Promise<UploadSession> {
    const session = await this.uploadSessionRepository.findOne({
      where: { video_id: videoId },
    });

    if (!session) throw new VideoNotFoundException();

    return session;
  }

  private assertSessionActive(session: UploadSession): void {
    if (session.status === UploadSessionStatus.Completed) {
      throw new UploadAlreadyCompletedException();
    }

    if (
      session.status === UploadSessionStatus.Aborted ||
      session.status === UploadSessionStatus.Expired
    ) {
      throw new UploadSessionNotActiveException();
    }
  }

  /**
   * A 72-bit token makes a collision negligible; the unique index is the
   * backstop, and the pre-check keeps the id stable before the transaction
   * opens (a failed statement inside it would abort the whole transaction).
   */
  private async reservePublicId(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const publicId = generatePublicId();
      const taken = await this.videoRepository.exists({
        where: { public_id: publicId },
      });

      if (!taken) return publicId;
    }

    throw new Error('Public identifier could not be reserved');
  }
}

function toStatusResponse(video: Video): VideoStatusResponse {
  return {
    public_id: video.public_id,
    status: video.status,
    original_filename: video.original_filename,
    size_bytes: video.size_bytes,
    duration_seconds: video.duration_seconds,
    width: video.width,
    height: video.height,
    video_codec: video.video_codec,
    audio_codec: video.audio_codec,
    failure_reason: video.failure_reason,
    processed_at: video.processed_at?.toISOString() ?? null,
    created_at: video.created_at.toISOString(),
    updated_at: video.updated_at.toISOString(),
  };
}

function mergeParts(
  storageParts: Awaited<ReturnType<StorageService['listParts']>>,
  ledgerParts: UploadPart[],
): UploadSessionPartResponse[] {
  const storageByNumber = new Map(
    storageParts.map((part) => [part.partNumber, part]),
  );
  const ledgerByNumber = new Map(
    ledgerParts.map((part) => [part.part_number, part]),
  );
  const partNumbers = [
    ...new Set([...storageByNumber.keys(), ...ledgerByNumber.keys()]),
  ].sort((left, right) => left - right);

  return partNumbers.map((partNumber) => {
    const inStorage = storageByNumber.get(partNumber);

    if (inStorage) {
      return {
        part_number: partNumber,
        status: UploadPartStatus.Uploaded,
        size_bytes: inStorage.sizeBytes,
      };
    }

    return {
      part_number: partNumber,
      status: UploadPartStatus.Pending,
      size_bytes: ledgerByNumber.get(partNumber)?.size_bytes ?? null,
    };
  });
}

function partsMatchStorage(
  storageParts: Awaited<ReturnType<StorageService['listParts']>>,
  reportedParts: CompleteUploadPartDto[],
): boolean {
  if (storageParts.length === 0) return false;
  if (storageParts.length !== reportedParts.length) return false;

  const reportedByNumber = new Map(
    reportedParts.map((part) => [part.part_number, part]),
  );

  return storageParts.every((storagePart) => {
    const reported = reportedByNumber.get(storagePart.partNumber);

    return (
      reported !== undefined &&
      normalizeEtag(reported.etag) === normalizeEtag(storagePart.etag)
    );
  });
}
