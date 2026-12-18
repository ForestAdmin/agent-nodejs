import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import { DataSourceCustomizer } from '../src';

async function setup(customize: (customizer: DataSourceCustomizer) => void = () => {}) {
  const customizer = new DataSourceCustomizer();
  customizer.addDataSource(async () =>
    factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'books',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.build({ columnType: 'Binary', isPrimaryKey: true }),
            title: factories.columnSchema.build(),
            secret: factories.columnSchema.build(),
          },
        }),
      }),
    ]),
  );
  customize(customizer);
  await customizer.getDataSource(jest.fn());

  return customizer;
}

describe('DataSourceCustomizer > getExposedCollection', () => {
  it('keeps the names an internal hook reads, without the removed fields', async () => {
    const customizer = await setup(c =>
      c.customizeCollection('books', books =>
        books.removeField('secret').renameField('title', 'name'),
      ),
    );

    const exposed = customizer.getCollection('books').getExposedCollection();

    expect(exposed.exposedNames).toEqual({ id: 'id', title: 'name' });
    expect(Object.keys(exposed.schema.fields)).toEqual(['id', 'title']);
    expect(
      exposed.exposeValues({ id: Buffer.from('abcd', 'hex'), title: 'Dune', secret: 'x' }),
    ).toEqual({ id: 'abcd', title: 'Dune' });
  });

  it('leaves out the fields missing from the record', async () => {
    const customizer = await setup();

    const exposed = customizer.getCollection('books').getExposedCollection();

    expect(exposed.exposeValues({ title: 'Dune' })).toEqual({ title: 'Dune' });
  });

  it('returns null for a removed collection', async () => {
    let exposed: unknown;
    await setup(c => {
      c.removeCollection('books');
      c.setFinalPlugin(dataSource => {
        exposed = dataSource.getCollection('books').getExposedCollection();
      });
    });

    expect(exposed).toBeNull();
  });
});

describe('DataSourceCustomizer > setFinalPlugin', () => {
  it('runs once per build, after the customizations queued later on', async () => {
    const calls: string[] = [];
    const customizer = await setup(c => {
      c.setFinalPlugin(() => {
        calls.push('replaced');
      });
      c.setFinalPlugin(() => {
        calls.push('final');
      });
      c.use(async () => {
        calls.push('queued');
      });
    });
    customizer.use(async () => {
      calls.push('queued later');
    });

    await customizer.getDataSource(jest.fn());

    expect(calls).toEqual(['queued', 'final', 'queued', 'queued later', 'final']);
  });
});
