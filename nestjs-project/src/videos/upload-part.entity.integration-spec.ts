import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { generatePublicId } from './public-id.util';
import { UploadPart, UploadPartStatus } from './upload-part.entity';
import { UploadSession } from './upload-session.entity';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video, UploadSession, UploadPart];

const PART_SIZE = 64 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

describe('UploadPart entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let sessionRepository: Repository<UploadSession>;
  let partRepository: Repository<UploadPart>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    sessionRepository = dataSource.getRepository(UploadSession);
    partRepository = dataSource.getRepository(UploadPart);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;

  async function createSession(): Promise<UploadSession> {
    const suffix = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `upload_part_${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Uploader',
        nickname: `partowner${suffix}`,
        user_id: user.id,
      }),
    );
    const publicId = generatePublicId();
    const video = await videoRepository.save(
      videoRepository.create({
        public_id: publicId,
        channel_id: channel.id,
        original_filename: 'clip.mp4',
        source_key: `videos/${channel.id}/${publicId}/source.mp4`,
      }),
    );

    return sessionRepository.save(
      sessionRepository.create({
        video_id: video.id,
        upload_id: 'multipart-upload-id',
        object_key: video.source_key,
        part_size: PART_SIZE,
        expires_at: new Date(Date.now() + SESSION_TTL_MS),
      }),
    );
  }

  function buildPart(session: UploadSession, partNumber: number): UploadPart {
    return partRepository.create({
      upload_session_id: session.id,
      part_number: partNumber,
    });
  }

  it('persists status as pending when none is supplied', async () => {
    const session = await createSession();

    const saved = await partRepository.save(buildPart(session, 1));

    expect(saved.status).toBe(UploadPartStatus.Pending);

    const persisted = await partRepository.findOneBy({ id: saved.id });
    expect(persisted?.status).toBe(UploadPartStatus.Pending);
  });

  it('leaves etag and size_bytes null until completion records them', async () => {
    const session = await createSession();

    const saved = await partRepository.save(buildPart(session, 1));

    expect(saved.etag).toBeNull();
    expect(saved.size_bytes).toBeNull();
  });

  it('rejects two parts sharing a part_number inside one session', async () => {
    const session = await createSession();

    await partRepository.save(buildPart(session, 3));

    await expect(partRepository.save(buildPart(session, 3))).rejects.toThrow();
  });

  it('allows the same part_number in two different sessions', async () => {
    const first = await createSession();
    const second = await createSession();

    await partRepository.save(buildPart(first, 3));
    const saved = await partRepository.save(buildPart(second, 3));

    expect(saved.id).toBeDefined();
  });

  it('enforces the foreign key to upload_sessions', async () => {
    await expect(
      partRepository.save({
        upload_session_id: '99999999-8888-4777-8666-555555555555',
        part_number: 1,
      }),
    ).rejects.toThrow();
  });

  it('creates both upload tables with their declared indexes', async () => {
    const tables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [['upload_parts', 'upload_sessions']],
    );

    expect(tables.map((table) => table.table_name)).toEqual([
      'upload_parts',
      'upload_sessions',
    ]);

    const indexes = await dataSource.query<{ indexdef: string }[]>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'upload_parts'`,
    );
    const uniquePartIndex = indexes.find((index) =>
      index.indexdef.includes('IDX_upload_parts_session_part_number'),
    );

    expect(uniquePartIndex).toBeDefined();
    expect(uniquePartIndex?.indexdef).toContain('UNIQUE');
    expect(uniquePartIndex?.indexdef).toContain('part_number');
  });

  it('records the etag and size_bytes written back at completion', async () => {
    const session = await createSession();
    const saved = await partRepository.save(buildPart(session, 1));

    saved.status = UploadPartStatus.Uploaded;
    saved.etag = '"5d41402abc4b2a76b9719d911017c592"';
    saved.size_bytes = 1024;

    const updated = await partRepository.save(saved);
    const persisted = await partRepository.findOneBy({ id: updated.id });

    expect(persisted?.status).toBe(UploadPartStatus.Uploaded);
    expect(persisted?.etag).toBe('"5d41402abc4b2a76b9719d911017c592"');
    expect(persisted?.size_bytes).toBe(1024);
    expect(typeof persisted?.size_bytes).toBe('number');
  });

  it('loads the owning session through the ManyToOne relation', async () => {
    const session = await createSession();
    const saved = await partRepository.save(buildPart(session, 1));

    const found = await partRepository.findOne({
      where: { id: saved.id },
      relations: ['upload_session'],
    });

    expect(found?.upload_session.id).toBe(session.id);
  });
});
