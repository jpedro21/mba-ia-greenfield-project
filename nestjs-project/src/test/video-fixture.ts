import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FetchedSource } from '../videos/processing/source-fetcher.service';
import { runBinary } from '../videos/processing/binary-runner.util';

const FFMPEG_BINARY = 'ffmpeg';
const TEMP_FIXTURE_DIRECTORY_PREFIX = 'streamtube-test-fixture-';

export const FIXTURE_DURATION_SECONDS = 2;
export const FIXTURE_WIDTH = 320;
export const FIXTURE_HEIGHT = 240;

/** A generated clip on disk, plus the cleanup handle the caller must run. */
export type FixtureClip = FetchedSource & { durationSeconds: number };

interface FixtureOptions {
  durationSeconds?: number;
  width?: number;
  height?: number;
  withAudio?: boolean;
}

/**
 * Generates a clip with the container's real `ffmpeg`, as TD-14 requires: no
 * binary asset in the repository and the metadata and thumbnail paths genuinely
 * exercised. Native encoders only (`mpeg4`, `aac`) so no external codec library
 * is needed by the image.
 */
export async function createFixtureClip(
  options: FixtureOptions = {},
): Promise<FixtureClip> {
  const durationSeconds = options.durationSeconds ?? FIXTURE_DURATION_SECONDS;
  const width = options.width ?? FIXTURE_WIDTH;
  const height = options.height ?? FIXTURE_HEIGHT;
  const directory = await mkdtemp(
    join(tmpdir(), TEMP_FIXTURE_DIRECTORY_PREFIX),
  );
  const path = join(directory, 'fixture.mp4');

  const args = [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc=size=${width}x${height}:rate=10:duration=${durationSeconds}`,
  ];

  if (options.withAudio) {
    args.push(
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSeconds}`,
    );
  }

  args.push(
    '-c:v',
    'mpeg4',
    ...(options.withAudio ? ['-c:a', 'aac'] : []),
    '-t',
    String(durationSeconds),
    path,
  );

  await runBinary(FFMPEG_BINARY, args);

  return {
    path,
    durationSeconds,
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
