import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { generatePublicId } from './public-id.util';
import { UploadPart } from './upload-part.entity';
import { UploadSession } from './upload-session.entity';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let userCounter = 0;

  async function createChannel(): Promise<Channel> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_entity_${++userCounter}@example.com`,
        password: 'hashed',
      }),
    );

    return channelRepository.save(
      channelRepository.create({
        name: 'Video Owner',
        nickname: `videoowner${userCounter}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channelId: string): Video {
    const publicId = generatePublicId();

    return videoRepository.create({
      public_id: publicId,
      channel_id: channelId,
      original_filename: 'clip.mp4',
      source_key: `videos/${channelId}/${publicId}/source.mp4`,
    });
  }

  it('persists status as draft when none is supplied', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel.id));

    expect(saved.status).toBe(VideoStatus.Draft);

    const persisted = await videoRepository.findOneBy({ id: saved.id });
    expect(persisted?.status).toBe(VideoStatus.Draft);
  });

  it('leaves every processing metadata field null on a fresh draft', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel.id));

    expect(saved.size_bytes).toBeNull();
    expect(saved.thumbnail_key).toBeNull();
    expect(saved.duration_seconds).toBeNull();
    expect(saved.width).toBeNull();
    expect(saved.height).toBeNull();
    expect(saved.video_codec).toBeNull();
    expect(saved.audio_codec).toBeNull();
    expect(saved.failure_reason).toBeNull();
    expect(saved.processed_at).toBeNull();
  });

  it('generates the created_at and updated_at timestamps', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel.id));

    expect(saved.created_at).toBeInstanceOf(Date);
    expect(saved.updated_at).toBeInstanceOf(Date);
  });

  it('rejects two videos sharing a public_id', async () => {
    const channel = await createChannel();
    const publicId = generatePublicId();

    await videoRepository.save(
      videoRepository.create({
        public_id: publicId,
        channel_id: channel.id,
        original_filename: 'first.mp4',
        source_key: `videos/${channel.id}/${publicId}/source.mp4`,
      }),
    );

    const duplicate = videoRepository.create({
      public_id: publicId,
      channel_id: channel.id,
      original_filename: 'second.mp4',
      source_key: `videos/${channel.id}/${publicId}/source.mov`,
    });

    await expect(videoRepository.save(duplicate)).rejects.toThrow();
  });

  it('enforces the foreign key to channels', async () => {
    const orphan = videoRepository.create({
      public_id: generatePublicId(),
      channel_id: '3f9a1c2b-4d5e-4f60-8a71-9b2c3d4e5f60',
      original_filename: 'orphan.mp4',
      source_key: 'videos/orphan/source.mp4',
    });

    await expect(videoRepository.save(orphan)).rejects.toThrow();
  });

  it('rejects a status outside the declared enum', async () => {
    const channel = await createChannel();
    const video = buildVideo(channel.id);

    await expect(
      videoRepository.save(
        videoRepository.create({ ...video, status: 'archived' as VideoStatus }),
      ),
    ).rejects.toThrow();
  });

  it('stores size_bytes and duration_seconds as numbers, not strings', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(
      videoRepository.create({
        ...buildVideo(channel.id),
        status: VideoStatus.Ready,
        size_bytes: 10 * 1024 * 1024 * 1024,
        duration_seconds: 12.5,
        width: 1920,
        height: 1080,
        video_codec: 'h264',
        audio_codec: 'aac',
        processed_at: new Date(),
      }),
    );

    const persisted = await videoRepository.findOneBy({ id: saved.id });

    expect(persisted?.size_bytes).toBe(10 * 1024 * 1024 * 1024);
    expect(typeof persisted?.size_bytes).toBe('number');
    expect(persisted?.duration_seconds).toBe(12.5);
    expect(typeof persisted?.duration_seconds).toBe('number');
    expect(persisted?.width).toBe(1920);
    expect(persisted?.height).toBe(1080);
    expect(persisted?.video_codec).toBe('h264');
    expect(persisted?.audio_codec).toBe('aac');
  });

  it('loads the owning channel through the ManyToOne relation', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(buildVideo(channel.id));

    const found = await videoRepository.findOne({
      where: { public_id: saved.public_id },
      relations: ['channel'],
    });

    expect(found?.channel.id).toBe(channel.id);
  });
});
