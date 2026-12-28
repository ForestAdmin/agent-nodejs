import type {
  Aggregation,
  Caller,
  Collection,
  DataSource,
  Operator,
  PaginatedFilter,
  Projection,
  RecordData,
} from '@forestadmin/datasource-toolkit';
import type { Readable } from 'stream';

import { ForbiddenError, NotFoundError } from '@forestadmin/datasource-toolkit';
import { createMockContext } from '@shopify/jest-koa-mocks';

import * as recordVisibility from '../../src/audit-trail/record-visibility';
import CountRelated from '../../src/routes/access/count-related';
import CsvRelated from '../../src/routes/access/csv-related';
import ListRelated from '../../src/routes/access/list-related';
import ActionRoute from '../../src/routes/modification/action/action';
import DissociateDeleteRelated from '../../src/routes/modification/dissociate-delete-related';
import AuthorizationService from '../../src/services/authorization/authorization';
import * as factories from '../__factories__';

describe('related records of a parent read within its scope', () => {
  const options = factories.forestAdminHttpDriverOptions.build();
  const filterOperators = new Set<Operator>(['Equal', 'In', 'NotEqual', 'NotIn', 'Present']);
  const column = (columnType: 'Number' | 'String') =>
    factories.columnSchema.build({ columnType, filterOperators });

  const rows: Record<string, RecordData[]> = {
    // Organizations are keyed on (region, number), and only the EU ones are in scope.
    organizations: [
      { region: 'EU', number: 1, code: 'eu-1' },
      { region: 'US', number: 1, code: 'us-1' },
    ],
    accounts: [
      { id: 10, organizationCode: 'eu-1' },
      { id: 20, organizationCode: 'us-1' },
    ],
    memberships: [
      { id: 100, organizationCode: 'eu-1', accountId: 10 },
      { id: 200, organizationCode: 'us-1', accountId: 20 },
    ],
  };

  const buildDataSource = (): DataSource => {
    const key = { isPrimaryKey: true, filterOperators };
    const dataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'organizations',
        schema: factories.collectionSchema.build({
          fields: {
            region: factories.columnSchema.build({ columnType: 'String', ...key }),
            number: factories.columnSchema.build({ columnType: 'Number', ...key }),
            code: column('String'),
            accounts: factories.oneToManySchema.build({
              foreignCollection: 'accounts',
              originKey: 'organizationCode',
              originKeyTarget: 'code',
            }),
            members: factories.manyToManySchema.build({
              foreignCollection: 'accounts',
              throughCollection: 'memberships',
              originKey: 'organizationCode',
              originKeyTarget: 'code',
              foreignKey: 'accountId',
              foreignKeyTarget: 'id',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'accounts',
        schema: factories.collectionSchema.build({
          actions: { Archive: { scope: 'Bulk' }, Recount: { scope: 'Global' } },
          fields: {
            id: factories.columnSchema.build({ columnType: 'Number', ...key }),
            organizationCode: column('String'),
          },
        }),
      }),
      factories.collection.build({
        name: 'memberships',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.build({ columnType: 'Number', ...key }),
            organizationCode: column('String'),
            accountId: column('Number'),
          },
        }),
      }),
    ]);

    dataSource.collections.forEach(collection => {
      const matching = (filter: PaginatedFilter) =>
        filter.conditionTree
          ? filter.conditionTree.apply(rows[collection.name], collection, 'Europe/Paris')
          : rows[collection.name];

      jest
        .spyOn(collection, 'list')
        .mockImplementation(async (_: Caller, filter: PaginatedFilter, projection: Projection) =>
          projection.apply(matching(filter)),
        );
      jest
        .spyOn(collection, 'aggregate')
        .mockImplementation(async (_: Caller, filter: PaginatedFilter, aggregation: Aggregation) =>
          aggregation.apply(matching(filter), 'Europe/Paris'),
        );
      jest.spyOn(collection, 'delete').mockResolvedValue();
      jest.spyOn(collection, 'update').mockResolvedValue();
      jest.spyOn(collection, 'getForm').mockResolvedValue([]);
      jest.spyOn(collection, 'execute').mockResolvedValue({
        type: 'Success',
        message: 'done',
        invalidated: new Set(),
      });
    });

    return dataSource;
  };

  const buildServices = ({ scoped = true } = {}) => {
    const forestAdminClient = factories.forestAdminClient.build();
    const { permissionService } = forestAdminClient;
    (permissionService.canOnCollection as jest.Mock).mockResolvedValue(true);
    (forestAdminClient.getScope as jest.Mock).mockImplementation(async ({ collectionName }) =>
      scoped && collectionName === 'organizations'
        ? { field: 'region', operator: 'equal', value: 'EU' }
        : null,
    );

    const services = factories.forestAdminHttpDriverServices.build();
    services.authorization = new AuthorizationService(forestAdminClient);
    services.serializer.serializeWithSearchMetadata = jest
      .fn()
      .mockImplementation((_, records) => records);

    return services;
  };

  const buildContext = (parentId?: string, query = {}, attributes?: Record<string, unknown>) =>
    createMockContext({
      state: { user: { id: 35, renderingId: 42, email: 'operator@domain.com' } },
      requestBody: attributes && { data: { attributes } },
      customProperties: {
        params: { parentId },
        query: { timezone: 'Europe/Paris', 'fields[accounts]': 'id', ...query },
      },
    });

  const inScope = 'EU|1';
  const outOfScope = 'US|1';
  const missing = 'EU|999';
  const selectAll = { all_records: true, all_records_ids_excluded: [] };

  const matchedIds = (collection: Collection, filter: PaginatedFilter) =>
    filter.conditionTree
      .apply(rows[collection.name], collection, 'Europe/Paris')
      .map(({ id }) => id);

  // The ids each collection was asked to write, by collection.
  const writtenIds = (dataSource: DataSource) =>
    Object.fromEntries(
      dataSource.collections
        .map(collection => {
          const calls = [collection.delete, collection.update].flatMap(
            write => (write as jest.Mock).mock.calls,
          );

          return [collection.name, calls.flatMap(([, filter]) => matchedIds(collection, filter))];
        })
        .filter(([, ids]) => ids.length),
    );

  const readCsv = async (stream: Readable) => {
    let csv = '';
    for await (const chunk of stream) csv += chunk;

    return csv;
  };

  describe.each(['accounts', 'members'])('reading "%s"', relation => {
    const list = async (parentId: string, services = buildServices()) => {
      const context = buildContext(parentId);
      const dataSource = buildDataSource();
      const route = new ListRelated(services, options, dataSource, 'organizations', relation);
      await route.handleListRelated(context);

      return context.response.body;
    };

    const count = async (parentId: string, services = buildServices()) => {
      const context = buildContext(parentId);
      const dataSource = buildDataSource();
      const route = new CountRelated(services, options, dataSource, 'organizations', relation);
      await route.handleCountRelated(context);

      return context.response.body;
    };

    const exportCsv = async (parentId: string, services = buildServices()) => {
      const context = buildContext(parentId, { header: '["Id"]', filename: 'accounts.csv' });
      const dataSource = buildDataSource();
      const route = new CsvRelated(services, options, dataSource, 'organizations', relation);
      await route.handleRelatedCsv(context);

      return readCsv(context.response.body as Readable);
    };

    it('should serve the related records of a parent in scope', async () => {
      expect(await list(inScope)).toEqual([{ id: 10 }]);
      expect(await count(inScope)).toEqual({ count: 1 });
      expect(await exportCsv(inScope)).toContain('10');
    });

    it('should serve the related records of any parent when its collection has no scope', async () => {
      const services = buildServices({ scoped: false });
      const lookup = jest.spyOn(recordVisibility, 'recordExists').mockClear();

      expect(await list(outOfScope, services)).toEqual([{ id: 20 }]);
      expect(await count(outOfScope, services)).toEqual({ count: 1 });
      expect(await exportCsv(outOfScope, services)).toContain('20');
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each([outOfScope, missing])('should answer 404 on the list of parent %s', async id => {
      await expect(list(id)).rejects.toThrow(NotFoundError);
    });

    it.each([outOfScope, missing])('should answer 404 on the count of parent %s', async id => {
      await expect(count(id)).rejects.toThrow(NotFoundError);
    });

    it.each([outOfScope, missing])('should answer 404 on the export of parent %s', async id => {
      await expect(exportCsv(id)).rejects.toThrow(NotFoundError);
    });
  });

  it.each([
    ['list', 'assertCanBrowse', ListRelated, 'handleListRelated'],
    ['count', 'assertCanBrowse', CountRelated, 'handleCountRelated'],
    ['count', 'assertCanReadQueryFields', CountRelated, 'handleCountRelated'],
    ['export', 'assertCanExport', CsvRelated, 'handleRelatedCsv'],
    [
      'dissociation',
      'assertCanEdit',
      DissociateDeleteRelated,
      'handleDissociateDeleteRelatedRoute',
    ],
  ] as const)(
    'should refuse the related %s on %s before looking the parent up',
    async (_, permission, Route, handler) => {
      const services = buildServices();
      const lookup = jest.spyOn(services.authorization, 'assertRecordInScope');
      jest
        .spyOn(services.authorization, permission)
        .mockRejectedValue(new ForbiddenError('Forbidden'));
      const route = new Route(services, options, buildDataSource(), 'organizations', 'accounts');

      await expect(route[handler](buildContext(outOfScope, {}, selectAll))).rejects.toThrow(
        ForbiddenError,
      );
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  describe.each([
    [{}, { accounts: { accounts: [10] }, members: { memberships: [100] } }],
    [
      { delete: 'true' },
      { accounts: { accounts: [10] }, members: { memberships: [100], accounts: [10] } },
    ],
  ])('a select-all on the relation with query %j', (query, written) => {
    const remove = async (parentId: string, relation: string) => {
      const dataSource = buildDataSource();
      const route = new DissociateDeleteRelated(
        buildServices(),
        options,
        dataSource,
        'organizations',
        relation,
      );
      const result = route.handleDissociateDeleteRelatedRoute(
        buildContext(parentId, query, selectAll),
      );

      return { dataSource, result };
    };

    it.each(['accounts', 'members'])('should apply to "%s" of a parent in scope', async name => {
      const { dataSource, result } = await remove(inScope, name);
      await result;

      expect(writtenIds(dataSource)).toEqual(written[name]);
    });

    it.each(['accounts', 'members'])('should answer 404 and write nothing on "%s"', async name => {
      const { dataSource, result } = await remove(outOfScope, name);

      await expect(result).rejects.toThrow(NotFoundError);
      dataSource.collections.forEach(collection => {
        expect(collection.delete).not.toHaveBeenCalled();
        expect(collection.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('an action on the related records', () => {
    const run = (
      parentId: string,
      attributes: Record<string, unknown>,
      { action = 'Archive', path = '' } = {},
    ) => {
      const { permissionService } = options.forestAdminClient;
      (permissionService.canTriggerCustomAction as jest.Mock).mockResolvedValue(true);
      (permissionService.canRequestCustomActionParameters as jest.Mock).mockResolvedValue(true);
      const dataSource = buildDataSource();
      const router = factories.router.mockAllMethods().build();
      new ActionRoute(buildServices(), options, dataSource, 'accounts', action).setupRoutes(router);
      const [, ...handlers] = (router.post as jest.Mock).mock.calls.find(([url]) =>
        path ? url.endsWith(path) : !url.includes('/hooks/'),
      );
      const context = buildContext(
        undefined,
        {},
        {
          values: {},
          parent_collection_name: 'organizations',
          parent_collection_id: parentId,
          parent_association_name: 'accounts',
          ...attributes,
        },
      );

      return { dataSource, result: handlers[handlers.length - 1](context) };
    };

    it('should run a select-all through a parent in scope', async () => {
      const { dataSource, result } = run(inScope, selectAll);
      await result;

      const accounts = dataSource.getCollection('accounts');
      const [, name, , filter] = (accounts.execute as jest.Mock).mock.calls[0];
      expect(name).toBe('Archive');
      expect(matchedIds(accounts, filter)).toEqual([10]);
    });

    it('should answer 404 to a select-all through a parent out of scope, and not run', async () => {
      const { dataSource, result } = run(outOfScope, selectAll);

      await expect(result).rejects.toThrow(NotFoundError);
      expect(dataSource.getCollection('accounts').execute).not.toHaveBeenCalled();
    });

    it('should answer 404 to a global action through a parent out of scope', async () => {
      const { dataSource, result } = run(outOfScope, {}, { action: 'Recount' });

      await expect(result).rejects.toThrow(NotFoundError);
      expect(dataSource.getCollection('accounts').execute).not.toHaveBeenCalled();
    });

    it('should answer 404 to the form of a select-all through a parent out of scope', async () => {
      const { dataSource, result } = run(outOfScope, selectAll, { path: '/hooks/load' });

      await expect(result).rejects.toThrow(NotFoundError);
      expect(dataSource.getCollection('accounts').getForm).not.toHaveBeenCalled();
    });

    it('should still run on records selected by id', async () => {
      const { dataSource, result } = run(outOfScope, { ids: ['20'] });
      await result;

      const accounts = dataSource.getCollection('accounts');
      const [, name, , filter] = (accounts.execute as jest.Mock).mock.calls[0];
      expect(name).toBe('Archive');
      expect(matchedIds(accounts, filter)).toEqual([20]);
    });
  });
});
