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

  const setup = async () => {
    const customizer = new DataSourceCustomizer();
    customizer.addDataSource(async () =>
      factories.dataSource.buildWithCollections([
        factories.collection.build({
          name: 'books',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              title: factories.columnSchema.build(),
            },
          }),
        }),
      ]),
    );
    customizer.customizeCollection('books', books =>
      books.renameField('title', 'name').addAction('Burn', {
        scope: 'Global',
        execute: async context => context.auditTrail.record(change),
      }),
    );
    const dataSource = await customizer.getDataSource(jest.fn());
    const run = () => dataSource.getCollection('books').execute(caller, 'Burn', {}, new Filter({}));

    return { customizer, run };
  };

  it('hands the caller and the change to the recorder, under the exposed field names', async () => {
    const { customizer, run } = await setup();
    const recorder = jest.fn();
    customizer.setAuditRecorder(recorder);

    await run();

    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder).toHaveBeenCalledWith(caller, { ...change, before: { name: 'Dune' } });
  });

  it('does nothing when no recorder is set', async () => {
    const { run } = await setup();

    await expect(run()).resolves.toMatchObject({ type: 'Success' });
  });
});
