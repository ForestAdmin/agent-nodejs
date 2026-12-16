import type { AuditedChange } from '../../../src';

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
});
