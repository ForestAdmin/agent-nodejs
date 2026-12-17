import type { AuditedChange } from '../../../src';
import type ActionContextSingle from '../../../src/decorators/actions/context/single';

import { Filter } from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import { DataSourceCustomizer } from '../../../src';

describe('context.auditTrail.record()', () => {
  const caller = factories.caller.build();
  const change: AuditedChange = {
    collection: 'books',
    recordId: 1,
    before: { title: 'Dune' },
    after: null,
  };

  const setup = async (
    recorded: AuditedChange = change,
    { beforeLoad = async () => {}, beforeRecord = async () => {} } = {},
  ) => {
    const customizer = new DataSourceCustomizer();
    const logger = jest.fn();
    customizer.addDataSource(async () => {
      await beforeLoad();

      return factories.dataSource.buildWithCollections([
        factories.collection.build({
          name: 'books',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              title: factories.columnSchema.build(),
            },
          }),
        }),
      ]);
    });
    customizer.customizeCollection('books', books =>
      books.renameField('title', 'name').addAction('Burn', {
        scope: 'Single',
        execute: async context => {
          await beforeRecord();
          await context.auditTrail.record(recorded);
        },
      }),
    );
    const dataSource = await customizer.getDataSource(logger);
    const run = () => dataSource.getCollection('books').execute(caller, 'Burn', {}, new Filter({}));

    return { customizer, logger, run };
  };

  it('hands the caller and the change to the recorder, under the exposed field names', async () => {
    const { customizer, run } = await setup();
    const recorder = jest.fn();
    customizer.setAuditRecorder(recorder);

    await run();

    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder).toHaveBeenCalledWith(caller, { ...change, before: { name: 'Dune' } });
  });

  it.each([
    ['before', { name: 'unknown', title: 'Dune' }],
    ['after', { title: 'Dune', name: 'unknown' }],
  ])('keeps a renamed field when an unknown one given %s it bears its name', async (_, before) => {
    const { customizer, run } = await setup({ ...change, before });
    const recorder = jest.fn();
    customizer.setAuditRecorder(recorder);

    await run();

    expect(recorder).toHaveBeenCalledWith(caller, { ...change, before: { name: 'Dune' } });
  });

  it('uses the exposed names when the agent restarts while the action runs', async () => {
    let restart: Promise<unknown>;

    let finishLoading = () => {};

    let loading = Promise.resolve();
    const { customizer, logger, run } = await setup(change, {
      beforeLoad: () => loading,
      beforeRecord: async () => {
        loading = new Promise(resolve => {
          finishLoading = resolve;
        });
        restart = customizer.getDataSource(logger);
      },
    });
    const recorder = jest.fn();
    customizer.setAuditRecorder(recorder);

    await run();
    finishLoading();
    await restart;

    expect(recorder).toHaveBeenCalledWith(caller, { ...change, before: { name: 'Dune' } });
  });

  it('warns and lets the action succeed when no recorder is set', async () => {
    const { logger, run } = await setup();

    await expect(run()).resolves.toMatchObject({ type: 'Success' });

    expect(logger).toHaveBeenCalledWith('Warn', expect.stringContaining('record() is ignored'));
  });

  it('only accepts the collections and fields of the generated schema', async () => {
    type Schema = {
      books: {
        plain: { id: number; title: string | null; meta: { pages: number; lang: string } };
        nested: { author: Schema['authors']['plain'] };
        flat: { 'author:name': string };
      };
      authors: { plain: { id: number; name: string }; nested: object; flat: object };
    };

    const record = jest.fn();
    const before = { id: 1, title: 'Dune' };
    const context = {
      auditTrail: { record },
      getRecord: async () => before,
    } as unknown as ActionContextSingle<Schema, 'books'>;
    const { auditTrail } = context;

    const book = await context.getRecord(['id', 'title']);
    await auditTrail.record({
      collection: 'books',
      recordId: book.id,
      before: book,
      after: { id: 1, title: null, meta: { pages: 412 } },
    });
    await auditTrail.record({
      collection: 'authors',
      recordId: 1,
      before: null,
      after: { name: 'Herbert' },
    });

    const created = { recordId: 1, before: null };
    // @ts-expect-error: unknown collection
    await auditTrail.record({ ...created, collection: 'boks', after: {} });
    // @ts-expect-error: unknown field
    await auditTrail.record({ ...created, collection: 'books', after: { titel: '' } });
    // @ts-expect-error: field of another collection
    await auditTrail.record({ ...created, collection: 'authors', after: { title: '' } });
    // @ts-expect-error: wrong value type
    await auditTrail.record({ ...created, collection: 'books', after: { title: 1 } });
    // @ts-expect-error: missing side
    await auditTrail.record({ ...created, collection: 'books' });

    expect(record).toHaveBeenNthCalledWith(1, {
      collection: 'books',
      recordId: 1,
      before,
      after: { id: 1, title: null, meta: { pages: 412 } },
    });
  });
});
