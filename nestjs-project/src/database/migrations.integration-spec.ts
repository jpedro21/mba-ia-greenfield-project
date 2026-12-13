import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Video } from '../videos/video.entity';
import { UploadPart } from '../videos/upload-part.entity';
import { UploadSession } from '../videos/upload-session.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1797185055841 } from './migrations/1797185055841-CreateVideos';
import { CreateUploadSessions1797185264367 } from './migrations/1797185264367-CreateUploadSessions';
import { createTestDataSource } from '../test/create-test-data-source';

const MIGRATIONS = [
  CreateUsersAndChannels1775687773260,
  CreateAuthTokens1777579850478,
  CreateVideos1797185055841,
  CreateUploadSessions1797185264367,
];

const MANAGED_TABLES = [
  'users',
  'channels',
  'refresh_tokens',
  'verification_tokens',
  'videos',
  'upload_sessions',
  'upload_parts',
];

const LAST_MIGRATION_TABLES = ['upload_sessions', 'upload_parts'];

/**
 * Postgres keeps a enum type after its table is dropped, so a re-applied
 * migration that declares the type would fail with "type already exists".
 * These are the types the migrations under test create.
 */
const MANAGED_TYPES = [
  'verification_tokens_type_enum',
  'videos_status_enum',
  'upload_sessions_status_enum',
  'upload_parts_status_enum',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [
        User,
        Channel,
        RefreshToken,
        VerificationToken,
        Video,
        UploadSession,
        UploadPart,
      ],
      {
        synchronize: false,
        migrations: MIGRATIONS,
      },
    );

    await dataSource.initialize();

    // Sequential drops: concurrent DDL against the same schema deadlocks.
    for (const table of [...MANAGED_TABLES, 'migrations']) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }

    for (const type of MANAGED_TYPES) {
      await dataSource.query(`DROP TYPE IF EXISTS "public"."${type}" CASCADE`);
    }
  });

  afterAll(async () => {
    // The revert test below undoes the most recent migration, leaving its tables
    // missing. Re-apply so the shared DB is fully migrated (with a complete
    // ledger) when subsequent suites run.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  it('applies all migrations and creates every table', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(MIGRATIONS.length);

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [[...MANAGED_TABLES].sort()],
    );
    const tableNames = result.map((r) => r.table_name);

    expect(tableNames).toEqual([...MANAGED_TABLES].sort());
  });

  it('reverts the last migration and removes the tables it created', async () => {
    await dataSource.undoLastMigration();

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [LAST_MIGRATION_TABLES],
    );

    expect(result).toHaveLength(0);
  });
});
