import { Injectable } from '@nestjs/common';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageService } from '../../storage/storage.service';
import { runBinary } from './binary-runner.util';
import {
  DEFAULT_THUMBNAIL_OFFSET_SECONDS,
  FFMPEG_BINARY,
  TEMP_THUMBNAIL_DIRECTORY_PREFIX,
  THUMBNAIL_CONTENT_TYPE,
  THUMBNAIL_FILENAME,
} from './processing.constants';

/**
 * Extracts one frame with `ffmpeg` and stores it as the thumbnail object
 * (TD-08, TD-02). A non-zero exit propagates its stderr as a processing failure
 * rather than being swallowed (TD-12).
 */
@Injectable()
export class ThumbnailService {
  constructor(private readonly storageService: StorageService) {}

  async generateThumbnail(
    sourcePath: string,
    channelId: string,
    publicId: string,
    offsetSeconds: number = DEFAULT_THUMBNAIL_OFFSET_SECONDS,
  ): Promise<string> {
    const directory = await mkdtemp(
      join(tmpdir(), TEMP_THUMBNAIL_DIRECTORY_PREFIX),
    );
    const framePath = join(directory, THUMBNAIL_FILENAME);

    try {
      await runBinary(FFMPEG_BINARY, [
        '-y',
        '-ss',
        String(offsetSeconds),
        '-i',
        sourcePath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        framePath,
      ]);

      const frame = await readFile(framePath);
      const key = this.storageService.buildThumbnailKey(channelId, publicId);

      await this.storageService.putObject(key, frame, THUMBNAIL_CONTENT_TYPE);

      return key;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
