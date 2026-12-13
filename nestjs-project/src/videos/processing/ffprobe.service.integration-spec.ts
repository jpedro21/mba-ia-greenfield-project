import { writeFile } from 'node:fs/promises';
import { createFixtureClip, type FixtureClip } from '../../test/video-fixture';
import { BinaryExecutionError } from './binary-runner.util';
import { FfprobeService } from './ffprobe.service';

describe('FfprobeService (integration)', () => {
  const ffprobeService = new FfprobeService();
  let fixture: FixtureClip;

  beforeAll(async () => {
    fixture = await createFixtureClip({ withAudio: true });
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  it('extracts duration, resolution and codecs from a real generated clip', async () => {
    const metadata = await ffprobeService.extractMetadata(fixture.path);

    expect(metadata.duration_seconds).toBeCloseTo(fixture.durationSeconds, 0);
    expect(metadata.width).toBe(320);
    expect(metadata.height).toBe(240);
    expect(metadata.video_codec).toBe('mpeg4');
    expect(metadata.audio_codec).toBe('aac');
  });

  it('reports a null audio codec for a clip generated without audio', async () => {
    const silent = await createFixtureClip({ withAudio: false });

    try {
      const metadata = await ffprobeService.extractMetadata(silent.path);

      expect(metadata.audio_codec).toBeNull();
      expect(metadata.video_codec).toBe('mpeg4');
    } finally {
      await silent.cleanup();
    }
  });

  it('fails on a file that is not valid media, carrying the binary stderr', async () => {
    const notMediaPath = `${fixture.path}.not-media`;
    await writeFile(notMediaPath, 'this is definitely not a video');

    const error = (await ffprobeService
      .extractMetadata(notMediaPath)
      .catch((caught: unknown) => caught)) as BinaryExecutionError;

    expect(error).toBeInstanceOf(BinaryExecutionError);
    expect(error.exitCode).not.toBe(0);
    expect(error.stderr.length).toBeGreaterThan(0);
    expect(error.message).toContain('ffprobe');
  });

  it('fails when the file does not exist at all', async () => {
    const error = (await ffprobeService
      .extractMetadata('/tmp/definitely-not-here/clip.mp4')
      .catch((caught: unknown) => caught)) as BinaryExecutionError;

    expect(error).toBeInstanceOf(BinaryExecutionError);
    expect(error.exitCode).not.toBe(0);
  });
});
