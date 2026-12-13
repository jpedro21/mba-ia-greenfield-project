import { BinaryOutputError } from './binary-runner.util';

/** The fields `ffprobe` supplies for the video record (TD-08). */
export interface VideoMetadata {
  duration_seconds: number;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  audio_codec: string | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string };
}

/**
 * Parses `ffprobe -print_format json -show_format -show_streams`. A clip with
 * no audio stream yields a `null` `audio_codec`; output that carries no video
 * stream at all is a processing failure rather than a partially-filled record.
 */
export function parseFfprobeOutput(raw: string): VideoMetadata {
  let parsed: FfprobeOutput;

  try {
    parsed = JSON.parse(raw) as FfprobeOutput;
  } catch {
    throw new BinaryOutputError('ffprobe output is not valid JSON');
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((stream) => stream.codec_type === 'video');

  if (!videoStream) {
    throw new BinaryOutputError('ffprobe output contains no video stream');
  }

  const duration = parseDuration(parsed.format?.duration, videoStream.duration);

  return {
    duration_seconds: duration,
    width: videoStream.width ?? null,
    height: videoStream.height ?? null,
    video_codec: videoStream.codec_name ?? null,
    audio_codec:
      streams.find((stream) => stream.codec_type === 'audio')?.codec_name ??
      null,
  };
}

function parseDuration(
  formatDuration: string | undefined,
  streamDuration: string | undefined,
): number {
  const candidate = Number(formatDuration ?? streamDuration);

  if (!Number.isFinite(candidate) || candidate <= 0) {
    throw new BinaryOutputError(
      'ffprobe output does not report a usable duration',
    );
  }

  return candidate;
}
