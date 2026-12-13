import { DataSource, EntitySchema, MigrationInterface } from 'typeorm';

interface TestDataSourceOptions {
  synchronize?: boolean;
  migrations?: (new () => MigrationInterface)[];
}

export function createTestDataSource(
  entities: (Function | string | EntitySchema<any>)[],
  options: TestDataSourceOptions = {},
): DataSource {
  const { synchronize = true, migrations } = options;
  return new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST ?? 'db',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'streamtube',
    password: process.env.DB_PASSWORD ?? 'streamtube',
    database: process.env.DB_DATABASE ?? 'streamtube',
    entities,
    synchronize,
    ...(migrations !== undefined && { migrations, migrationsRun: false }),
  });
}

/**
 * Tables this suite's fixtures touch, in deletion order. `videos` and the
 * upload tables reference `channels`, so they must be emptied first — a leftover
 * video row otherwise makes every later suite's `DELETE FROM "channels"` fail
 * its foreign key.
 */
const MANAGED_TABLES = [
  'upload_parts',
  'upload_sessions',
  'videos',
  'refresh_tokens',
  'verification_tokens',
  'channels',
  'users',
];

export async function cleanAllTables(dataSource: DataSource): Promise<void> {
  const existing = await dataSource.query<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'`,
  );
  const present = new Set(existing.map((row) => row.table_name));

  for (const table of MANAGED_TABLES) {
    if (!present.has(table)) continue;

    await dataSource.query(`DELETE FROM "${table}"`);
  }
}
