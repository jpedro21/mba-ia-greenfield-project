import { DataSource } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import { createTestDataSource } from '../../test/create-test-data-source';
import { CreateVideos1797185055841 } from '../../database/migrations/1797185055841-CreateVideos';
import { UploadPart } from '../upload-part.entity';
import { UploadSession } from '../upload-session.entity';
import { Video } from '../video.entity';

const MIGRATION_NAME = 'CreateVideos1797185055841';
const VIDEO_INDEX_NAMES = [
  'IDX_videos_channel_id',
  'IDX_videos_public_id',
  'IDX_videos_status_created_at',
];

describe('CreateVideos migration (integration)', () => {
  let dataSource: DataSource;
  let appliedMigrationNames: string[];

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, Video, UploadSession, UploadPart],
      {
        synchronize: false,
        migrations: [CreateVideos1797185055841],
      },
    );
    await dataSource.initialize();

    // Surgical setup: drop only what this migration owns and clear its ledger
    // row, so the migration genuinely re-applies without disturbing the other
    // suites sharing this database.
    await dataSource.query('DROP TABLE IF EXISTS "videos" CASCADE');
    await dataSource.query(
      'DROP TYPE IF EXISTS "public"."videos_status_enum" CASCADE',
    );
    await dataSource.query('DELETE FROM migrations WHERE name = $1', [
      MIGRATION_NAME,
    ]);

    appliedMigrationNames = (await dataSource.runMigrations()).map(
      (migration) => migration.name,
    );
  });

  afterAll(async () => {
    // Re-applies CreateVideos so later suites see the table and a complete ledger.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  it('applies the migration and creates the videos table', async () => {
    expect(appliedMigrationNames).toEqual([MIGRATION_NAME]);

    const tables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'videos'`,
    );

    expect(tables).toHaveLength(1);
  });

  it('creates the three declared indexes, with public_id unique', async () => {
    const definitions = await dataSource.query<{ indexdef: string }[]>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'videos'`,
    );

    for (const expected of VIDEO_INDEX_NAMES) {
      expect(
        definitions.some((definition) =>
          definition.indexdef.includes(expected),
        ),
      ).toBe(true);
    }

    const publicIdIndex = definitions.find((definition) =>
      definition.indexdef.includes('IDX_videos_public_id'),
    );

    expect(publicIdIndex?.indexdef).toContain('UNIQUE');
  });

  it('creates the status enum with the four lifecycle values', async () => {
    const values = await dataSource.query<{ enumlabel: string }[]>(
      `SELECT enumlabel FROM pg_enum
       JOIN pg_type ON pg_type.oid = pg_enum.enumtypid
       WHERE pg_type.typname = 'videos_status_enum'
       ORDER BY enumsortorder`,
    );

    expect(values.map((value) => value.enumlabel)).toEqual([
      'draft',
      'processing',
      'ready',
      'failed',
    ]);
  });

  it('creates the foreign key from videos to channels', async () => {
    const constraints = await dataSource.query<{ conname: string }[]>(
      `SELECT conname FROM pg_constraint
       WHERE conrelid = 'videos'::regclass AND contype = 'f'`,
    );

    expect(constraints).toHaveLength(1);
  });

  it('reverts the migration, removing the table, its indexes and the enum', async () => {
    await dataSource.undoLastMigration();

    const tables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'videos'`,
    );
    expect(tables).toHaveLength(0);

    const indexes = await dataSource.query<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [VIDEO_INDEX_NAMES],
    );
    expect(indexes).toHaveLength(0);

    const types = await dataSource.query<{ typname: string }[]>(
      `SELECT typname FROM pg_type WHERE typname = 'videos_status_enum'`,
    );
    expect(types).toHaveLength(0);
  });
});
