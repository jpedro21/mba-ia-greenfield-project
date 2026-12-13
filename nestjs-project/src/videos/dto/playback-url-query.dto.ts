import { IsIn, IsOptional } from 'class-validator';
import { PLAYBACK_DISPOSITIONS } from '../videos.constants';
import type { DownloadDisposition } from '../../storage/storage.service';

export class PlaybackUrlQueryDto {
  /** `inline` streams in place (default); `attachment` downloads the file. */
  @IsOptional()
  @IsIn(PLAYBACK_DISPOSITIONS)
  disposition?: DownloadDisposition;
}
