import { BinaryOutputError } from './binary-runner.util';
import { parseFfprobeOutput } from './ffprobe-output.util';

const VIDEO_ONLY_CLIP = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_name: 'mpeg4',
      codec_type: 'video',
      width: 320,
      height: 240,
      duration: '2.000000',
    },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '2.000000' },
});

const CLIP_WITH_AUDIO = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_name: 'mpeg4',
      codec_type: 'video',
      width: 640,
      height: 480,
      duration: '5.000000',
    },
    {
      index: 1,
      codec_name: 'aac',
      codec_type: 'audio',
      sample_rate: '44100',
      duration: '5.000000',
    },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '5.000000' },
});

describe('parseFfprobeOutput (unit)', () => {
  it('extracts duration, resolution and codecs from a minimal clip', () => {
    expect(parseFfprobeOutput(VIDEO_ONLY_CLIP)).toEqual({
      duration_seconds: 2,
      width: 320,
      height: 240,
      video_codec: 'mpeg4',
      audio_codec: null,
    });
  });

  it('reports the audio codec when the clip carries an audio stream', () => {
    const metadata = parseFfprobeOutput(CLIP_WITH_AUDIO);

    expect(metadata.duration_seconds).toBe(5);
    expect(metadata.width).toBe(640);
    expect(metadata.height).toBe(480);
    expect(metadata.video_codec).toBe('mpeg4');
    expect(metadata.audio_codec).toBe('aac');
  });

  it('leaves the audio codec null for a clip with no audio stream', () => {
    const metadata = parseFfprobeOutput(VIDEO_ONLY_CLIP);

    expect(metadata.audio_codec).toBeNull();
  });

  it('falls back to the stream duration when the container reports none', () => {
    const metadata = parseFfprobeOutput(
      JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            codec_name: 'mpeg4',
            width: 100,
            height: 100,
            duration: '3.5',
          },
        ],
        format: {},
      }),
    );

    expect(metadata.duration_seconds).toBe(3.5);
  });

  it('treats unparsable output as a processing failure', () => {
    const error = catchError(() => parseFfprobeOutput('not json at all'));

    expect(error).toBeInstanceOf(BinaryOutputError);
    expect((error as Error).message).toContain('not valid JSON');
  });

  it('treats output with no video stream as a processing failure', () => {
    const error = catchError(() =>
      parseFfprobeOutput(
        JSON.stringify({
          streams: [{ codec_type: 'audio', codec_name: 'aac' }],
          format: { duration: '5.000000' },
        }),
      ),
    );

    expect(error).toBeInstanceOf(BinaryOutputError);
    expect((error as Error).message).toContain('no video stream');
  });

  it('treats output without a usable duration as a processing failure', () => {
    const error = catchError(() =>
      parseFfprobeOutput(
        JSON.stringify({
          streams: [{ codec_type: 'video', codec_name: 'mpeg4' }],
          format: {},
        }),
      ),
    );

    expect(error).toBeInstanceOf(BinaryOutputError);
    expect((error as Error).message).toContain('usable duration');
  });
});

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }

  throw new Error('expected the call to throw');
}
