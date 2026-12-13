import { DomainException } from '../common/exceptions/domain.exception';

export class FileSizeExceedsLimitException extends DomainException {
  constructor() {
    super(
      'FILE_SIZE_EXCEEDS_LIMIT',
      400,
      'Declared file size exceeds the 10 GB limit',
    );
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoNotOwnerException extends DomainException {
  constructor() {
    super('VIDEO_NOT_OWNER', 403, 'Video belongs to another channel');
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready for playback');
  }
}

export class VideoProcessingFailedException extends DomainException {
  constructor() {
    super('VIDEO_PROCESSING_FAILED', 409, 'Video processing failed');
  }
}

export class UploadAlreadyCompletedException extends DomainException {
  constructor() {
    super('UPLOAD_ALREADY_COMPLETED', 409, 'Upload already completed');
  }
}

export class UploadSessionNotActiveException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SESSION_NOT_ACTIVE',
      409,
      'Upload session is no longer active',
    );
  }
}

export class UploadPartsMismatchException extends DomainException {
  constructor() {
    super(
      'UPLOAD_PARTS_MISMATCH',
      409,
      'Reported parts do not match object storage',
    );
  }
}

/**
 * The authenticated user has no channel, so no video can be owned by them.
 * Not enumerated in the phase's Error Catalog — see the completion report.
 */
export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'Channel not found');
  }
}
