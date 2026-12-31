import type { DataSource, Operator } from '@forestadmin/datasource-toolkit';
import type { Readable } from 'stream';

import { ForbiddenError } from '@forestadmin/datasource-toolkit';
import { createMockContext } from '@shopify/jest-koa-mocks';

import Chart from '../../src/routes/access/chart';
import Count from '../../src/routes/access/count';
import CountRelated from '../../src/routes/access/count-related';
import Csv from '../../src/routes/access/csv';
import CsvRelated from '../../src/routes/access/csv-related';
import Get from '../../src/routes/access/get';
import List from '../../src/routes/access/list';
import ListRelated from '../../src/routes/access/list-related';
import ActionRoute from '../../src/routes/modification/action/action';
import Delete from '../../src/routes/modification/delete';
import DissociateDeleteRelated from '../../src/routes/modification/dissociate-delete-related';
import Update from '../../src/routes/modification/update';
import AuthorizationService from '../../src/services/authorization/authorization';
import * as factories from '../__factories__';

describe('scopes on related collections', () => {
  const options = factories.forestAdminHttpDriverOptions.build();

  const filterOperators = new Set<Operator>(['Equal', 'Missing']);

  const buildDataSource = (): DataSource => {
    const dataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'cards',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            accountId: factories.columnSchema.build({ columnType: 'Number', filterOperators }),
            holderId: factories.columnSchema.build({ columnType: 'Number', filterOperators }),
            account: factories.manyToOneSchema.build({
              foreignCollection: 'accounts',
              foreignKey: 'accountId',
            }),
            holder: factories.manyToOneSchema.build({
              foreignCollection: 'holders',
              foreignKey: 'holderId',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'accounts',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            iban: factories.columnSchema.build({ columnType: 'String', filterOperators }),
            openedAt: factories.columnSchema.build({
              columnType: 'Date',
              filterOperators: new Set<Operator>(['Today', 'Yesterday']),
            }),
            organizationId: factories.columnSchema.build({ columnType: 'Number', filterOperators }),
            organization: factories.manyToOneSchema.build({
              foreignCollection: 'organizations',
              foreignKey: 'organizationId',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'organizations',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            name: factories.columnSchema.build({ columnType: 'String', filterOperators }),
            accounts: factories.oneToManySchema.build({
              foreignCollection: 'accounts',
              originKey: 'organizationId',
              originKeyTarget: 'id',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'holders',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            fullName: factories.columnSchema.build({ columnType: 'String' }),
            nationalId: factories.columnSchema.build({ columnType: 'String' }),
            region: factories.columnSchema.build({ columnType: 'String' }),
            cards: factories.oneToManySchema.build({
              foreignCollection: 'cards',
              originKey: 'holderId',
              originKeyTarget: 'id',
            }),
            membership: factories.oneToOneSchema.build({
              foreignCollection: 'memberships',
              originKey: 'holderId',
              originKeyTarget: 'id',
            }),
            organizations: factories.manyToManySchema.build({
              foreignCollection: 'organizations',
              throughCollection: 'memberships',
              originKey: 'holderId',
              originKeyTarget: 'id',
              foreignKey: 'organizationId',
              foreignKeyTarget: 'id',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'memberships',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            holderId: factories.columnSchema.build({ columnType: 'Number' }),
            organizationId: factories.columnSchema.build({ columnType: 'Number' }),
            status: factories.columnSchema.build({ columnType: 'String', filterOperators }),
            holder: factories.manyToOneSchema.build({
              foreignCollection: 'holders',
              foreignKey: 'holderId',
            }),
            organization: factories.manyToOneSchema.build({
              foreignCollection: 'organizations',
              foreignKey: 'organizationId',
            }),
          },
        }),
      }),
    ]);

    // The datasource answers which related records are in scope: accounts 10 and 30, holder 100,
    // organization 1.
    const inScope = { accounts: [10, 30], holders: [100], organizations: [1] };
    Object.entries(inScope).forEach(([name, ids]) => {
      jest.spyOn(dataSource.getCollection(name), 'list').mockResolvedValue(ids.map(id => ({ id })));
    });

    return dataSource;
  };

  const scopes = {
    accounts: { field: 'organization:name', operator: 'equal', value: 'OwnOrg' },
    holders: { field: 'region', operator: 'equal', value: 'EU' },
    organizations: { field: 'name', operator: 'equal', value: 'OwnOrg' },
    memberships: { field: 'status', operator: 'equal', value: 'active' },
  };

  const buildServices = ({ flagged = true as boolean | string[] } = {}) => {
    const forestAdminClient = factories.forestAdminClient.build();

    (forestAdminClient.permissionService.canOnCollection as jest.Mock).mockResolvedValue(true);
    (forestAdminClient.getScope as jest.Mock).mockImplementation(
      async ({ collectionName }) => scopes[collectionName] ?? null,
    );
    (forestAdminClient.scopeAppliesToRelatedRecords as jest.Mock).mockImplementation(
      async ({ collectionName }) =>
        Array.isArray(flagged) ? flagged.includes(collectionName) : flagged,
    );

    const services = factories.forestAdminHttpDriverServices.build();
    services.authorization = new AuthorizationService(forestAdminClient);
    services.serializer.serialize = jest.fn();
    services.serializer.serializeWithSearchMetadata = jest.fn();

    return services;
  };

  const buildContext = (customProperties: Record<string, unknown>, headers = {}, body?: unknown) =>
    createMockContext({
      headers,
      requestBody: body,
      state: { user: { id: 35, renderingId: 42, email: 'operator@domain.com' } },
      customProperties: {
        ...customProperties,
        query: { timezone: 'Europe/Paris', ...(customProperties.query as object) },
      },
    });

  const cards = [
    {
      id: 1,
      account: { id: 10, iban: 'FR76', organization: { id: 1, name: 'OwnOrg' } },
      holder: { id: 100, nationalId: 'EU-1', region: 'EU' },
    },
    {
      id: 2,
      account: { id: 20, iban: 'DE22', organization: { id: 2, name: 'AnotherTenant' } },
      holder: { id: 100, nationalId: 'EU-1', region: 'EU' },
    },
    {
      id: 3,
      account: { id: 30, iban: 'FR14', organization: { id: 1, name: 'OwnOrg' } },
      holder: { id: 300, nationalId: 'US-3', region: 'US' },
    },
    { id: 4, account: null, holder: { id: 100, nationalId: 'EU-1', region: 'EU' } },
  ];
  const projectionHeader = { 'forest-projection': 'id,account:iban,holder:nationalId' };
  const exportQuery = {
    header: 'Id,Iban',
    'fields[cards]': 'id,account',
    'fields[account]': 'iban',
  };

  const readCsv = async (stream: Readable) => {
    let csv = '';
    for await (const chunk of stream) csv += chunk;

    return csv;
  };

  describe('list', () => {
    it('should fetch the key of each scoped related record', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new List(buildServices(), options, dataSource, 'cards').handleList(
        buildContext({}, projectionHeader),
      );

      expect(list).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.arrayContaining(['account:id', 'holder:id']),
      );
    });

    it('should keep every card and empty the related records outside their scope', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(cards);

      await new List(services, options, dataSource, 'cards').handleList(
        buildContext({}, projectionHeader),
      );

      expect(services.serializer.serializeWithSearchMetadata).toHaveBeenCalledWith(
        dataSource.getCollection('cards'),
        [
          { id: 1, account: { id: 10, iban: 'FR76' }, holder: { id: 100, nationalId: 'EU-1' } },
          { id: 2, account: null, holder: { id: 100, nationalId: 'EU-1' } },
          { id: 3, account: { id: 30, iban: 'FR14' }, holder: null },
          { id: 4, account: null, holder: { id: 100, nationalId: 'EU-1' } },
        ],
        null,
      );
    });
  });

  describe('when the related scopes are not flagged', () => {
    it('should serve the related records unchanged', async () => {
      const dataSource = buildDataSource();
      const services = buildServices({ flagged: false });
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(cards);

      await new List(services, options, dataSource, 'cards').handleList(
        buildContext({}, projectionHeader),
      );

      expect(services.serializer.serializeWithSearchMetadata).toHaveBeenCalledWith(
        dataSource.getCollection('cards'),
        cards,
        null,
      );
    });

    it('should not query the related collections', async () => {
      const dataSource = buildDataSource();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(cards);

      await new List(buildServices({ flagged: false }), options, dataSource, 'cards').handleList(
        buildContext({}, projectionHeader),
      );

      expect(dataSource.getCollection('accounts').list).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('should serve the card with its out-of-scope account emptied', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([cards[1]]);

      await new Get(services, options, dataSource, 'cards').handleGet(
        buildContext({ params: { id: '2' } }, projectionHeader),
      );

      expect(services.serializer.serialize).toHaveBeenCalledWith(
        dataSource.getCollection('cards'),
        { id: 2, account: null, holder: { id: 100, nationalId: 'EU-1' } },
      );
    });
  });

  describe('update', () => {
    it('should serve the updated card with its out-of-scope account emptied', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      services.serializer.deserialize = jest.fn().mockReturnValue({ id: 2 });
      jest.spyOn(dataSource.getCollection('cards'), 'update').mockResolvedValue();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([cards[1]]);

      await new Update(services, options, dataSource, 'cards').handleUpdate(
        buildContext({ params: { id: '2' } }, {}, { data: { attributes: {} } }),
      );

      expect(services.serializer.serialize).toHaveBeenCalledWith(
        dataSource.getCollection('cards'),
        expect.objectContaining({ id: 2, account: null }),
      );
    });
  });

  describe('foreign keys served with the record', () => {
    const keyed = cards.map(card => ({ ...card, accountId: card.account?.id ?? null }));
    const keyHeader = { 'forest-projection': 'id,accountId' };

    const listed = async (
      headers: Record<string, string>,
      { flagged = true as boolean | string[], keyInId = false } = {},
    ) => {
      const dataSource = buildDataSource();
      const services = buildServices({ flagged });

      if (keyInId) {
        Object.assign(dataSource.getCollection('cards').schema.fields.accountId, {
          isPrimaryKey: true,
        });
      }

      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(keyed);

      await new List(services, options, dataSource, 'cards').handleList(buildContext({}, headers));

      return (services.serializer.serializeWithSearchMetadata as jest.Mock).mock.calls[0][1];
    };

    it('should empty the key of an out-of-scope account and keep the others', async () => {
      expect(await listed(keyHeader)).toEqual([
        { id: 1, accountId: 10 },
        { id: 2, accountId: null },
        { id: 3, accountId: 30 },
        { id: 4, accountId: null },
      ]);
    });

    it('should serve the key of a card read by id the way its account is served', async () => {
      const served = async (id: number) => {
        const dataSource = buildDataSource();
        const services = buildServices();
        jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([keyed[id - 1]]);

        await new Get(services, options, dataSource, 'cards').handleGet(
          buildContext({ params: { id: String(id) } }, keyHeader),
        );

        return (services.serializer.serialize as jest.Mock).mock.calls[0][1];
      };

      expect(await served(1)).toEqual({ id: 1, accountId: 10 });
      expect(await served(2)).toEqual({ id: 2, accountId: null });
    });

    it('should keep the key when the account scope is not flagged', async () => {
      // With no scope to apply, the records are served as the datasource returned them.
      const records = await listed(keyHeader, { flagged: ['holders'] });

      expect(records.map(({ id, accountId }) => ({ id, accountId }))).toEqual([
        { id: 1, accountId: 10 },
        { id: 2, accountId: 20 },
        { id: 3, accountId: 30 },
        { id: 4, accountId: null },
      ]);
    });

    it('should keep a key that is part of the primary key, and empty its account', async () => {
      const records = await listed(
        { 'forest-projection': 'id,accountId,account:iban' },
        { keyInId: true },
      );

      expect(records[1]).toEqual({ id: 2, accountId: 20, account: null });
    });

    it('should leave the cell of an out-of-scope account key empty in an export', async () => {
      const dataSource = buildDataSource();
      const context = buildContext({
        query: { header: 'Id,Account', 'fields[cards]': 'id,accountId' },
      });
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(keyed.slice(0, 2));

      await new Csv(buildServices(), options, dataSource, 'cards').handleCsv(context);

      expect(await readCsv(context.response.body as Readable)).toEqual('Id,Account\n1,10\n2,\n');
    });
  });

  describe('csv', () => {
    it('should leave the cells of an out-of-scope related record empty', async () => {
      const dataSource = buildDataSource();
      const context = buildContext({ query: exportQuery });
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(cards.slice(0, 2));

      await new Csv(buildServices(), options, dataSource, 'cards').handleCsv(context);

      expect(await readCsv(context.response.body as Readable)).toEqual('Id,Iban\n1,FR76\n2,\n');
    });
  });

  describe('related routes', () => {
    it('should empty the out-of-scope records reached from the related collection', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([cards[1]]);

      await new ListRelated(services, options, dataSource, 'holders', 'cards').handleListRelated(
        buildContext({ params: { parentId: '100' } }, projectionHeader),
      );

      expect(services.serializer.serializeWithSearchMetadata).toHaveBeenCalledWith(
        dataSource.getCollection('cards'),
        [{ id: 2, account: null, holder: { id: 100, nationalId: 'EU-1' } }],
        null,
      );
    });

    it('should match the related cards on their holder as written', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new ListRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleListRelated(buildContext({ params: { parentId: '100' } }, projectionHeader));

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual({
        field: 'holderId',
        operator: 'Equal',
        value: 100,
      });
    });

    it('should leave the out-of-scope cells empty in a related export', async () => {
      const dataSource = buildDataSource();
      const context = buildContext({ params: { parentId: '100' }, query: exportQuery });
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue(cards.slice(0, 2));

      await new CsvRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleRelatedCsv(context);

      expect(await readCsv(context.response.body as Readable)).toEqual('Id,Iban\n1,FR76\n2,\n');
    });
  });

  describe('leaderboard', () => {
    const leaderboard = (relationshipFieldName: string, labelFieldName: string) => ({
      type: 'Leaderboard',
      aggregator: 'Count',
      relationshipFieldName,
      labelFieldName,
      limit: 5,
    });

    it('should apply the scope of the aggregated one-to-many collection', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = leaderboard('accounts', 'name');
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      scopes.organizations.value = 'Root';
      const aggregate = jest
        .spyOn(dataSource.getCollection('accounts'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'organizations').handleChart(
        buildContext({}, {}, body),
      );
      scopes.organizations.value = 'OwnOrg';

      expect(aggregate.mock.calls[0][1].conditionTree).toEqual(
        expect.objectContaining({
          aggregator: 'And',
          conditions: [
            expect.objectContaining({ field: 'organization:name', value: 'Root' }),
            expect.objectContaining({ field: 'organization:name', value: 'OwnOrg' }),
            expect.objectContaining({
              aggregator: 'Or',
              conditions: [
                expect.objectContaining({ field: 'organization:name', value: 'Root' }),
                expect.objectContaining({ field: 'organizationId', operator: 'Missing' }),
              ],
            }),
          ],
        }),
      );
    });

    it('should aggregate under the root scope only when the aggregated scope is not flagged', async () => {
      const dataSource = buildDataSource();
      const services = buildServices({ flagged: false });
      const body = leaderboard('accounts', 'name');
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      scopes.organizations.value = 'Root';
      const aggregate = jest
        .spyOn(dataSource.getCollection('accounts'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'organizations').handleChart(
        buildContext({}, {}, body),
      );
      scopes.organizations.value = 'OwnOrg';

      expect(aggregate.mock.calls[0][1].conditionTree).toEqual(
        expect.objectContaining({ field: 'organization:name', value: 'Root' }),
      );
    });

    it('should apply the scopes of the through and foreign collections of a many-to-many', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = leaderboard('organizations', 'fullName');
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('memberships'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'holders').handleChart(
        buildContext({}, {}, body),
      );

      expect(aggregate.mock.calls[0][1].conditionTree).toEqual(
        expect.objectContaining({
          aggregator: 'And',
          conditions: [
            expect.objectContaining({ field: 'holder:region', value: 'EU' }),
            expect.objectContaining({ field: 'status', value: 'active' }),
            expect.objectContaining({ field: 'organization:name', value: 'OwnOrg' }),
            expect.objectContaining({
              aggregator: 'Or',
              conditions: [
                expect.objectContaining({ field: 'holder:region', value: 'EU' }),
                expect.objectContaining({ field: 'holderId', operator: 'Missing' }),
              ],
            }),
          ],
        }),
      );
    });
  });

  describe('filters, sorts and searches through a scoped relation', () => {
    const filterOn = (field: string, value: unknown = 'FR76') => ({
      filters: JSON.stringify({ field, operator: 'equal', value }),
    });
    const missingIban = { filters: JSON.stringify({ field: 'account:iban', operator: 'missing' }) };
    const accountInScope = {
      field: 'account:organization:name',
      operator: 'Equal',
      value: 'OwnOrg',
    };
    const inScopeOrNoAccount = {
      aggregator: 'Or',
      conditions: [
        { field: 'account:organization:name', operator: 'Equal', value: 'OwnOrg' },
        { field: 'accountId', operator: 'Missing' },
      ],
    };
    const organizationInScopeOrAbsent = {
      aggregator: 'Or',
      conditions: [
        { field: 'account:organization:name', operator: 'Equal', value: 'OwnOrg' },
        { field: 'accountId', operator: 'Missing' },
        { field: 'account:organizationId', operator: 'Missing' },
      ],
    };

    const listedTree = async (
      query: Record<string, unknown>,
      flagged: boolean | string[] = true,
    ) => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new List(buildServices({ flagged }), options, dataSource, 'cards').handleList(
        buildContext({ query }, projectionHeader),
      );

      return list.mock.calls[0][1].conditionTree?.toPlainObject();
    };

    const excludedFrom = (filter: unknown) =>
      (filter as { searchExcludedCollections?: string[] }).searchExcludedCollections;
    const allScoped = ['accounts', 'holders', 'memberships', 'organizations'];
    const missingIbanRestricted = {
      aggregator: 'And',
      conditions: [{ field: 'account:iban', operator: 'Missing' }, inScopeOrNoAccount],
    };
    const holderCardsRestricted = {
      ...missingIbanRestricted,
      conditions: [
        ...missingIbanRestricted.conditions,
        { field: 'holderId', operator: 'Equal', value: 100 },
      ],
    };

    it('should match a card only when its account is in scope', async () => {
      expect(await listedTree(filterOn('account:iban'))).toEqual({
        aggregator: 'And',
        conditions: [{ field: 'account:iban', operator: 'Equal', value: 'FR76' }, accountInScope],
      });
    });

    it('should also match a card with no account when an empty value meets the condition', async () => {
      expect(await listedTree(missingIban)).toEqual(missingIbanRestricted);
    });

    it('should restrict a condition on each scoped relation it crosses', async () => {
      // A card with no account has no organization either, whatever the relation layer reads.
      expect(await listedTree(filterOn('account:organization:name', 'OwnOrg'))).toEqual({
        aggregator: 'And',
        conditions: [
          { field: 'account:organization:name', operator: 'Equal', value: 'OwnOrg' },
          accountInScope,
          accountInScope,
        ],
      });
    });

    it('should match a holder only when its one-to-one membership is in scope', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('holders'), 'list').mockResolvedValue([]);

      await new List(buildServices(), options, dataSource, 'holders').handleList(
        buildContext({ query: filterOn('membership:status', 'active') }),
      );

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual({
        aggregator: 'And',
        conditions: [
          { field: 'membership:status', operator: 'Equal', value: 'active' },
          { field: 'membership:status', operator: 'Equal', value: 'active' },
          { field: 'region', operator: 'Equal', value: 'EU' },
        ],
      });
    });

    it('should leave a condition on the card itself unchanged', async () => {
      expect(await listedTree(filterOn('id', 2))).toEqual({
        field: 'id',
        operator: 'Equal',
        value: 2,
      });
    });

    it('should read the foreign key of a scoped relation as the relation is served', async () => {
      expect(await listedTree(filterOn('accountId', 20))).toEqual({
        aggregator: 'And',
        conditions: [{ field: 'accountId', operator: 'Equal', value: 20 }, accountInScope],
      });
    });

    it('should leave a foreign key that is part of the primary key unchanged', async () => {
      const dataSource = buildDataSource();
      Object.assign(dataSource.getCollection('cards').schema.fields.accountId, {
        isPrimaryKey: true,
      });
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new List(buildServices(), options, dataSource, 'cards').handleList(
        buildContext(
          { query: { ...filterOn('accountId', 20), sort: 'accountId' } },
          projectionHeader,
        ),
      );

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual({
        field: 'accountId',
        operator: 'Equal',
        value: 20,
      });
      expect(list.mock.calls[0][1].sort[0]).toEqual({ field: 'accountId', ascending: true });
    });

    it('should read a foreign key on a related record as its relation is served', async () => {
      expect(await listedTree(filterOn('account:organizationId', 5), ['organizations'])).toEqual({
        aggregator: 'And',
        conditions: [
          { field: 'account:organizationId', operator: 'Equal', value: 5 },
          accountInScope,
        ],
      });
    });

    it('should leave the foreign key of a relation whose scope is not flagged unchanged', async () => {
      expect(await listedTree(filterOn('holderId', 300), ['accounts'])).toEqual({
        field: 'holderId',
        operator: 'Equal',
        value: 300,
      });
    });

    it('should leave the condition unchanged when the related scope is not flagged', async () => {
      expect(await listedTree(filterOn('account:iban'), false)).toEqual({
        field: 'account:iban',
        operator: 'Equal',
        value: 'FR76',
      });
    });

    it("should keep the card's own scope as written", async () => {
      (scopes as Record<string, unknown>).cards = {
        field: 'account:iban',
        operator: 'equal',
        value: 'FR76',
      };

      try {
        expect(await listedTree({})).toEqual({
          field: 'account:iban',
          operator: 'Equal',
          value: 'FR76',
        });
      } finally {
        delete (scopes as Record<string, unknown>).cards;
      }
    });

    it('should count only the cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([{ value: 1, group: {} }]);

      await new Count(buildServices(), options, dataSource, 'cards').handleCount(
        buildContext({ query: missingIban }),
      );

      expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(
        missingIbanRestricted,
      );
    });

    it('should refuse a sort through a scoped relation', async () => {
      const dataSource = buildDataSource();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await expect(
        new List(buildServices(), options, dataSource, 'cards').handleList(
          buildContext({ query: { sort: 'account.iban' } }, projectionHeader),
        ),
      ).rejects.toThrow(ForbiddenError);
    });

    it('should refuse a sort on the foreign key of a scoped relation', async () => {
      const dataSource = buildDataSource();
      jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await expect(
        new List(buildServices(), options, dataSource, 'cards').handleList(
          buildContext({ query: { sort: 'accountId' } }, projectionHeader),
        ),
      ).rejects.toThrow(ForbiddenError);
    });

    it('should sort through the relation when its scope is not flagged', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new List(buildServices({ flagged: false }), options, dataSource, 'cards').handleList(
        buildContext({ query: { sort: 'account.iban' } }, projectionHeader),
      );

      expect(list.mock.calls[0][1].sort[0]).toEqual({ field: 'account:iban', ascending: true });
    });

    it('should tell the search which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;

      await new List(buildServices(), options, dataSource, 'cards').handleList(
        buildContext({ query: { search: 'FR76' } }, projectionHeader),
      );

      expect([...excludedFrom(list.mock.calls[0][1])].sort()).toEqual([
        'accounts',
        'holders',
        'memberships',
        'organizations',
      ]);
    });

    it('should leave no collection out of the search when no scope is flagged', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;

      await new List(buildServices({ flagged: false }), options, dataSource, 'cards').handleList(
        buildContext({ query: { search: 'FR76' } }, projectionHeader),
      );

      expect(excludedFrom(list.mock.calls[0][1]) ?? []).toEqual([]);
    });

    it('should leave out of the search only the collections whose scope is flagged', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;

      await new List(
        buildServices({ flagged: ['memberships'] }),
        options,
        dataSource,
        'cards',
      ).handleList(buildContext({ query: { search: 'FR76' } }, projectionHeader));

      expect(excludedFrom(list.mock.calls[0][1])).toEqual(['memberships']);
    });

    it('should restrict only the related condition of an Or mixing it with an own field', async () => {
      const filters = JSON.stringify({
        aggregator: 'or',
        conditions: [
          { field: 'account:iban', operator: 'equal', value: 'FR76' },
          { field: 'id', operator: 'equal', value: 2 },
        ],
      });

      expect(await listedTree({ filters })).toEqual({
        aggregator: 'Or',
        conditions: [
          {
            aggregator: 'And',
            conditions: [
              { field: 'account:iban', operator: 'Equal', value: 'FR76' },
              accountInScope,
            ],
          },
          { field: 'id', operator: 'Equal', value: 2 },
        ],
      });
    });

    it('should leave out of a pie chart the cards whose account is hidden', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = { type: 'Pie', aggregator: 'Count', groupByFieldName: 'account:iban' };
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'cards').handleChart(
        buildContext({}, {}, body),
      );

      expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(inScopeOrNoAccount);
    });

    it.each([
      { type: 'Pie', aggregator: 'Count', groupByFieldName: 'accountId' },
      { type: 'Value', aggregator: 'Sum', aggregateFieldName: 'accountId' },
    ])(
      'should leave out of a $type chart on the foreign key the cards whose account is hidden',
      async body => {
        const dataSource = buildDataSource();
        const services = buildServices();
        (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
        const aggregate = jest
          .spyOn(dataSource.getCollection('cards'), 'aggregate')
          .mockResolvedValue([]);

        await new Chart(services, options, dataSource, 'cards').handleChart(
          buildContext({}, {}, body),
        );

        expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(
          inScopeOrNoAccount,
        );
      },
    );

    it('should run a bulk action only on the cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.actions = {
        Freeze: { scope: 'Bulk', staticForm: true },
      };
      const cardsCollection = dataSource.getCollection('cards');
      jest.spyOn(cardsCollection, 'getForm').mockResolvedValue([]);
      const execute = jest
        .spyOn(cardsCollection, 'execute')
        .mockResolvedValue({ type: 'Error', message: 'the result does not matter' });
      const route = new ActionRoute(buildServices(), options, dataSource, 'cards', 'Freeze');
      // @ts-expect-error: the permission service is private to the route
      const { actionAuthorizationService } = route;
      jest.spyOn(actionAuthorizationService, 'assertCanTriggerCustomAction').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            values: {},
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: missingIban,
          },
        },
      };

      // @ts-expect-error: the handler is registered on the router by setupRoutes
      await route.handleExecute(buildContext({}, {}, body));

      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][3].conditionTree.toPlainObject()).toEqual(missingIbanRestricted);
    });

    it('should tell the search of a bulk action which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.actions = {
        Freeze: { scope: 'Bulk', staticForm: true },
      };
      const cardsCollection = dataSource.getCollection('cards');
      cardsCollection.schema.searchable = true;
      jest.spyOn(cardsCollection, 'getForm').mockResolvedValue([]);
      const execute = jest
        .spyOn(cardsCollection, 'execute')
        .mockResolvedValue({ type: 'Error', message: 'the result does not matter' });
      const route = new ActionRoute(buildServices(), options, dataSource, 'cards', 'Freeze');
      // @ts-expect-error: the permission service is private to the route
      const { actionAuthorizationService } = route;
      jest.spyOn(actionAuthorizationService, 'assertCanTriggerCustomAction').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            values: {},
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: { search: 'FR76' },
          },
        },
      };

      // @ts-expect-error: the handler is registered on the router by setupRoutes
      await route.handleExecute(buildContext({}, {}, body));

      expect([...excludedFrom(execute.mock.calls[0][3])].sort()).toEqual(allScoped);
    });

    it('should leave out of a value chart the cards whose account is hidden', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = {
        type: 'Value',
        aggregator: 'Sum',
        aggregateFieldName: 'account:organizationId',
      };
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'cards').handleChart(
        buildContext({}, {}, body),
      );

      // The organization key is read as the organization is served, on top of the account.
      expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual({
        aggregator: 'And',
        conditions: [inScopeOrNoAccount, organizationInScopeOrAbsent],
      });
    });

    it.each([
      [
        'line',
        {
          type: 'Line',
          aggregator: 'Sum',
          aggregateFieldName: 'account:organizationId',
          groupByFieldName: 'id',
          timeRange: 'Day',
        },
      ],
      [
        'objective',
        {
          type: 'Objective',
          aggregator: 'Sum',
          aggregateFieldName: 'account:organizationId',
          objective: 10,
        },
      ],
    ])('should leave out of a %s chart the cards whose account is hidden', async (_, body) => {
      const dataSource = buildDataSource();
      const services = buildServices();
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'cards').handleChart(
        buildContext({}, {}, body),
      );

      const tree = aggregate.mock.calls[0][1].conditionTree.toPlainObject() as {
        aggregator?: string;
        conditions?: unknown[];
      };
      // A line chart also keeps the rows whose date it groups on is present.
      expect(tree.aggregator === 'And' ? tree.conditions : [tree]).toContainEqual(
        inScopeOrNoAccount,
      );
    });

    it('should count the previous period of a value chart filtered through a scoped relation', async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = {
        type: 'Value',
        aggregator: 'Count',
        filter: JSON.stringify({ field: 'account:openedAt', operator: 'today' }),
      };
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([{ value: 1, group: {} }]);

      await new Chart(services, options, dataSource, 'cards').handleChart(
        buildContext({}, {}, body),
      );

      expect(aggregate).toHaveBeenCalledTimes(2);
      expect(aggregate.mock.calls[1][1].conditionTree.toPlainObject()).toEqual({
        aggregator: 'And',
        conditions: [{ field: 'account:openedAt', operator: 'Yesterday' }, inScopeOrNoAccount],
      });
    });

    it("should restrict a chart's own filter through a scoped relation", async () => {
      const dataSource = buildDataSource();
      const services = buildServices();
      const body = {
        type: 'Pie',
        aggregator: 'Count',
        groupByFieldName: 'id',
        filter: JSON.stringify({ field: 'account:iban', operator: 'missing' }),
      };
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);

      await new Chart(services, options, dataSource, 'cards').handleChart(
        buildContext({}, {}, body),
      );

      expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(
        missingIbanRestricted,
      );
    });

    it('should tell the search of a count which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.searchable = true;
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([{ value: 1, group: {} }]);

      await new Count(buildServices(), options, dataSource, 'cards').handleCount(
        buildContext({ query: { search: 'FR76' } }),
      );

      expect([...excludedFrom(aggregate.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of an export which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.searchable = true;
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      const context = buildContext({ query: { ...exportQuery, search: 'FR76' } });

      await new Csv(buildServices(), options, dataSource, 'cards').handleCsv(context);
      await readCsv(context.response.body as Readable);

      expect([...excludedFrom(list.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of a bulk delete which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.searchable = true;
      const remove = jest.spyOn(dataSource.getCollection('cards'), 'delete').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: { search: 'FR76', searchExtended: true },
          },
        },
      };

      await new Delete(buildServices(), options, dataSource, 'cards').handleListDelete(
        buildContext({}, {}, body),
      );

      expect([...excludedFrom(remove.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of a related bulk delete which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      dataSource.getCollection('cards').schema.searchable = true;
      const remove = jest.spyOn(dataSource.getCollection('cards'), 'delete').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: { search: 'FR76', searchExtended: true },
          },
        },
      };

      await new DissociateDeleteRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleDissociateDeleteRelatedRoute(
        buildContext({ params: { parentId: '100' }, query: { delete: 'true' } }, {}, body),
      );

      expect([...excludedFrom(remove.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of a related list which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;

      await new ListRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleListRelated(
        buildContext({ params: { parentId: '100' }, query: { search: 'FR76' } }, projectionHeader),
      );

      expect([...excludedFrom(list.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of a related count which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;

      await new CountRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleCountRelated(
        buildContext({ params: { parentId: '100' }, query: { search: 'FR76' } }),
      );

      expect([...excludedFrom(aggregate.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should tell the search of a related export which scoped collections to leave out', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      dataSource.getCollection('cards').schema.searchable = true;
      const context = buildContext({
        params: { parentId: '100' },
        query: { ...exportQuery, search: 'FR76' },
      });

      await new CsvRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleRelatedCsv(context);
      await readCsv(context.response.body as Readable);

      expect([...excludedFrom(list.mock.calls[0][1])].sort()).toEqual(allScoped);
    });

    it('should export only the related cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      const context = buildContext({
        params: { parentId: '100' },
        query: { ...exportQuery, ...missingIban },
      });

      await new CsvRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleRelatedCsv(context);
      await readCsv(context.response.body as Readable);

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(holderCardsRestricted);
    });

    it('should list only the related cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);

      await new ListRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleListRelated(
        buildContext({ params: { parentId: '100' }, query: missingIban }, projectionHeader),
      );

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(holderCardsRestricted);
    });

    it('should count only the related cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const aggregate = jest
        .spyOn(dataSource.getCollection('cards'), 'aggregate')
        .mockResolvedValue([]);

      await new CountRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleCountRelated(buildContext({ params: { parentId: '100' }, query: missingIban }));

      expect(aggregate.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(
        holderCardsRestricted,
      );
    });

    it('should export only the cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const list = jest.spyOn(dataSource.getCollection('cards'), 'list').mockResolvedValue([]);
      const context = buildContext({ query: { ...exportQuery, ...missingIban } });

      await new Csv(buildServices(), options, dataSource, 'cards').handleCsv(context);
      await readCsv(context.response.body as Readable);

      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(missingIbanRestricted);
    });

    it('should delete only the cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const remove = jest.spyOn(dataSource.getCollection('cards'), 'delete').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: missingIban,
          },
        },
      };

      await new Delete(buildServices(), options, dataSource, 'cards').handleListDelete(
        buildContext({}, {}, body),
      );

      expect(remove.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(missingIbanRestricted);
    });

    it('should delete only the related cards whose account is in scope or absent', async () => {
      const dataSource = buildDataSource();
      const remove = jest.spyOn(dataSource.getCollection('cards'), 'delete').mockResolvedValue();
      const body = {
        data: {
          attributes: {
            all_records: true,
            all_records_ids_excluded: [],
            all_records_subset_query: missingIban,
          },
        },
      };

      await new DissociateDeleteRelated(
        buildServices(),
        options,
        dataSource,
        'holders',
        'cards',
      ).handleDissociateDeleteRelatedRoute(
        buildContext({ params: { parentId: '100' }, query: { delete: 'true' } }, {}, body),
      );

      expect(remove.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(holderCardsRestricted);
    });
  });
});
