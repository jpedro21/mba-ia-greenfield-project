import { Injectable } from '@nestjs/common';
import { runBinary } from './binary-runner.util';
import { parseFfprobeOutput, type VideoMetadata } from './ffprobe-output.util';
import { FFPROBE_BINARY } from './processing.constants';

const FFPROBE_ARGUMENTS = [
  '-v',
  'error',
  '-print_format',
  'json',
  '-show_format',
  '-show_streams',
];

/**
 * Extracts duration, resolution, and codecs by invoking `ffprobe` directly
 * (TD-08). A non-zero exit or unparsable output propagates its stderr, which is
 * what the failure policy records (TD-12).
 */
@Injectable()
export class FfprobeService {
  async extractMetadata(path: string): Promise<VideoMetadata> {
    const output = await runBinary(FFPROBE_BINARY, [
      ...FFPROBE_ARGUMENTS,
      path,
    ]);

    return parseFfprobeOutput(output);
  }
}
