import { Injectable } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { StorageService } from '../../storage/storage.service';
import { TEMP_SOURCE_DIRECTORY_PREFIX } from './processing.constants';

export interface FetchedSource {
  path: string;
  /** Removes the temporary directory — the caller must always run it. */
  cleanup: () => Promise<void>;
}

/**
 * Pulls the source object into the worker's own filesystem before any binary
 * touches it. The worker shares no volume with the API, so the copy is local
 * and temporary by construction (TD-07, TD-08).
 */
@Injectable()
export class SourceFetcherService {
  constructor(private readonly storageService: StorageService) {}

  async fetchToTempFile(sourceKey: string): Promise<FetchedSource> {
    const directory = await mkdtemp(
      join(tmpdir(), TEMP_SOURCE_DIRECTORY_PREFIX),
    );
    const path = join(directory, basename(sourceKey) || 'source');

    try {
      await this.storageService.downloadToFile(sourceKey, path);
    } catch (error) {
      // Nothing was handed to the caller, so reclaim the directory here.
      await rm(directory, { recursive: true, force: true });

      throw error;
    }

    return {
      path,
      cleanup: async () => {
        await rm(directory, { recursive: true, force: true });
      },
    };
  }
}
