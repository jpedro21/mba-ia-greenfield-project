import { VideoStatus } from './video.entity';
import { UploadPartStatus } from './upload-part.entity';
import { UploadSessionStatus } from './upload-session.entity';

export interface CreateDraftUploadResponse {
  public_id: string;
  status: VideoStatus;
  upload_id: string;
  part_size: number;
  expires_at: string;
}

export interface VideoStatusResponse {
  public_id: string;
  status: VideoStatus;
  original_filename: string;
  size_bytes: number | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  audio_codec: string | null;
  failure_reason: string | null;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UploadSessionPartResponse {
  part_number: number;
  status: UploadPartStatus;
  size_bytes: number | null;
}

export interface UploadSessionResponse {
  status: UploadSessionStatus;
  part_size: number;
  expires_at: string;
  parts: UploadSessionPartResponse[];
}

export interface MintedPartUrlResponse {
  part_number: number;
  url: string;
  expires_at: string;
}

export interface MintedPartUrlsResponse {
  parts: MintedPartUrlResponse[];
}

export interface CompleteUploadResponse {
  public_id: string;
  status: VideoStatus;
}

export interface PlaybackUrlResponse {
  url: string;
  expires_at: string;
}
