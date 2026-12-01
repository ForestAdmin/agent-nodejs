import 'dotenv/config';

export type SqlEngine = 'mariadb' | 'mssql' | 'mysql';

export type SqlOptions = {
  dialect: 'mariadb' | 'mssql' | 'mysql' | 'postgres';
  username: string;
  password: string;
  host: string;
  port: number;
  database: string;
};

const FULL_MODE_OPTIONS: Record<SqlEngine, SqlOptions> = {
  mariadb: {
    dialect: 'mariadb',
    username: 'example',
    password: 'password',
    host: 'localhost',
    port: 3808,
    database: 'example',
  },
  mssql: {
    dialect: 'mssql',
    username: 'sa',
    password: 'yourStrong(!)Password',
    host: 'localhost',
    port: 1433,
    database: 'example',
  },
  mysql: {
    dialect: 'mysql',
    username: 'example',
    password: 'password',
    host: 'localhost',
    port: 3306,
    database: 'example',
  },
};

// The database the example's shared Postgres and MongoDB containers hold its data in. Its light-mode
// SQL engines live beside it as <name>_<engine>. Setting EXAMPLE_DATABASE gives a checkout data of
// its own, so `yarn db:seed`, which drops and refills them, leaves other checkouts' data alone.
export function exampleDatabase(name = process.env.EXAMPLE_DATABASE): string {
  return name || 'example';
}

export function isLightMode(exampleLight: string | undefined): boolean {
  return exampleLight !== 'false';
}

export function sqlOptions(
  engine: SqlEngine,
  lightMode = isLightMode(process.env.EXAMPLE_LIGHT),
): SqlOptions {
  if (!lightMode) return FULL_MODE_OPTIONS[engine];

  return {
    dialect: 'postgres',
    username: 'example',
    password: 'password',
    host: 'localhost',
    port: 5442,
    database: `${exampleDatabase()}_${engine}`,
  };
}

export function sqlUri(
  engine: SqlEngine,
  lightMode = isLightMode(process.env.EXAMPLE_LIGHT),
): string {
  const { dialect, username, password, host, port, database } = sqlOptions(engine, lightMode);

  return `${dialect}://${username}:${password}@${host}:${port}/${database}`;
}
