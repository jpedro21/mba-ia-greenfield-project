import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { generatePublicId } from './public-id.util';
import { UploadPart } from './upload-part.entity';
import { UploadSession, UploadSessionStatus } from './upload-session.entity';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];

const PART_SIZE = 64 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

describe('UploadSession entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let sessionRepository: Repository<UploadSession>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    sessionRepository = dataSource.getRepository(UploadSession);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;

  async function createVideo(): Promise<Video> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `upload_session_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Uploader',
        nickname: `uploader${suffix}`,
        user_id: user.id,
      }),
    );
    const publicId = generatePublicId();

    return videoRepository.save(
      videoRepository.create({
        public_id: publicId,
        channel_id: channel.id,
        original_filename: 'clip.mp4',
        source_key: `videos/${channel.id}/${publicId}/source.mp4`,
      }),
    );
  }

  function buildSession(video: Video): UploadSession {
    return sessionRepository.create({
      video_id: video.id,
      upload_id: 'multipart-upload-id',
      object_key: video.source_key,
      part_size: PART_SIZE,
      expires_at: new Date(Date.now() + SESSION_TTL_MS),
    });
  }

  it('persists status as uploading when none is supplied', async () => {
    const video = await createVideo();

    const saved = await sessionRepository.save(buildSession(video));

    expect(saved.status).toBe(UploadSessionStatus.Uploading);

    const persisted = await sessionRepository.findOneBy({ id: saved.id });
    expect(persisted?.status).toBe(UploadSessionStatus.Uploading);
  });

  it('stores part_size as a number', async () => {
    const video = await createVideo();

    const saved = await sessionRepository.save(buildSession(video));
    const persisted = await sessionRepository.findOneBy({ id: saved.id });

    expect(persisted?.part_size).toBe(PART_SIZE);
    expect(typeof persisted?.part_size).toBe('number');
  });

  it('requires expires_at', async () => {
    const video = await createVideo();

    await expect(
      sessionRepository.save({
        ...buildSession(video),
        expires_at: null as unknown as Date,
      }),
    ).rejects.toThrow();
  });

  it('enforces one session per video', async () => {
    const video = await createVideo();

    await sessionRepository.save(buildSession(video));

    await expect(sessionRepository.save(buildSession(video))).rejects.toThrow();
  });

  it('enforces the foreign key to videos', async () => {
    await expect(
      sessionRepository.save({
        video_id: '11111111-2222-4333-8444-555555555555',
        upload_id: 'orphan-upload-id',
        object_key: 'videos/orphan/source.mp4',
        part_size: PART_SIZE,
        expires_at: new Date(Date.now() + SESSION_TTL_MS),
      }),
    ).rejects.toThrow();
  });

  it('creates the (status, expires_at) composite index the sweep queries', async () => {
    const indexes = await dataSource.query<{ indexdef: string }[]>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'upload_sessions'`,
    );

    const sweepIndex = indexes.find((index) =>
      index.indexdef.includes('IDX_upload_sessions_status_expires_at'),
    );

    expect(sweepIndex).toBeDefined();
    expect(sweepIndex?.indexdef).toContain('expires_at');
  });

  it('loads the owning video through the one-to-one relation', async () => {
    const video = await createVideo();
    const saved = await sessionRepository.save(buildSession(video));

    const found = await sessionRepository.findOne({
      where: { id: saved.id },
      relations: ['video'],
    });

    expect(found?.video.public_id).toBe(video.public_id);
  });
});
