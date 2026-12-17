import {
  exampleDatabase,
  isLightMode,
  mongoUri,
  postgresUri,
  sqlOptions,
  sqlUri,
} from '../../src/connections/sql-options';

describe('sql connection options', () => {
  // sql-options loads .env, where a developer may set EXAMPLE_DATABASE: every test starts without it.
  const { EXAMPLE_DATABASE } = process.env;

  beforeEach(() => {
    delete process.env.EXAMPLE_DATABASE;
  });

  afterAll(() => {
    if (EXAMPLE_DATABASE !== undefined) process.env.EXAMPLE_DATABASE = EXAMPLE_DATABASE;
  });

  it('runs in light mode unless EXAMPLE_LIGHT is false, like docker compose up', () => {
    expect(isLightMode(undefined)).toBe(true);
    expect(isLightMode('true')).toBe(true);
    expect(isLightMode('false')).toBe(false);
  });

  describe('when no mode is passed', () => {
    const { EXAMPLE_LIGHT } = process.env;

    afterEach(() => {
      if (EXAMPLE_LIGHT === undefined) delete process.env.EXAMPLE_LIGHT;
      else process.env.EXAMPLE_LIGHT = EXAMPLE_LIGHT;
    });

    it('reads EXAMPLE_LIGHT=false and points to the full mode container', () => {
      process.env.EXAMPLE_LIGHT = 'false';

      expect(sqlUri('mysql')).toBe('mysql://example:password@localhost:3306/example');
      expect(sqlOptions('mssql')).toEqual(
        expect.objectContaining({ dialect: 'mssql', port: 1433 }),
      );
    });

    it('defaults to light mode when EXAMPLE_LIGHT is unset', () => {
      delete process.env.EXAMPLE_LIGHT;

      expect(sqlUri('mysql')).toBe('postgres://example:password@localhost:5442/example_mysql');
    });
  });

  it('points each engine to its own container in full mode', () => {
    expect(sqlUri('mysql', false)).toBe('mysql://example:password@localhost:3306/example');
    expect(sqlUri('mariadb', false)).toBe('mariadb://example:password@localhost:3808/example');
    expect(sqlUri('mssql', false)).toBe('mssql://sa:yourStrong(!)Password@localhost:1433/example');
  });

  it('points each engine to its own database in the postgres container in light mode', () => {
    expect(sqlUri('mysql', true)).toBe('postgres://example:password@localhost:5442/example_mysql');
    expect(sqlUri('mariadb', true)).toBe(
      'postgres://example:password@localhost:5442/example_mariadb',
    );
    expect(sqlUri('mssql', true)).toBe('postgres://example:password@localhost:5442/example_mssql');
  });

  it('gives the same target as an options object', () => {
    expect(sqlOptions('mariadb', true)).toEqual({
      dialect: 'postgres',
      username: 'example',
      password: 'password',
      host: 'localhost',
      port: 5442,
      database: 'example_mariadb',
    });
  });

  describe('with EXAMPLE_DATABASE', () => {
    it('names the example database example when unset or empty', () => {
      expect(exampleDatabase(undefined)).toBe('example');
      expect(exampleDatabase('')).toBe('example');
      expect(exampleDatabase('example_mine')).toBe('example_mine');
    });

    it('puts the light-mode engines beside it', () => {
      process.env.EXAMPLE_DATABASE = 'example_mine';

      expect(sqlUri('mysql', true)).toBe(
        'postgres://example:password@localhost:5442/example_mine_mysql',
      );
    });

    it('leaves the full mode containers on their own database', () => {
      process.env.EXAMPLE_DATABASE = 'example_mine';

      expect(sqlUri('mysql', false)).toBe('mysql://example:password@localhost:3306/example');
    });

    it('points postgres and mongo at the named database', () => {
      process.env.EXAMPLE_DATABASE = 'example_mine';

      expect(postgresUri()).toBe('postgres://example:password@localhost:5442/example_mine');
      expect(mongoUri()).toBe(
        'mongodb://root:password@localhost:27027/example_mine?authSource=admin',
      );
    });

    it('keeps postgres on example and mongo on its default database when unset', () => {
      expect(postgresUri()).toBe('postgres://example:password@localhost:5442/example');
      expect(mongoUri()).toBe('mongodb://root:password@localhost:27027');
    });
  });
});
