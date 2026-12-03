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

// The database the example's shared Postgres container holds its data in. Its light-mode SQL engines
// live beside it as <name>_<engine>. Setting EXAMPLE_DATABASE gives a checkout data of its own in
// light mode, so `yarn db:seed`, which drops and refills them, leaves other checkouts' data alone.
// Full mode's MySQL, MariaDB and MSSQL containers are shared and keep their `example` database.
export function exampleDatabase(name = process.env.EXAMPLE_DATABASE): string {
  return name || 'example';
}

export function postgresUri(): string {
  return `postgres://example:password@localhost:5442/${exampleDatabase()}`;
}

// Unset, mongo's default database, `test`, where the data has always been.
export function mongoUri(name = process.env.EXAMPLE_DATABASE): string {
  return name
    ? `mongodb://root:password@localhost:27027/${name}?authSource=admin`
    : 'mongodb://root:password@localhost:27027';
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
