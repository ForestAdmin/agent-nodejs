import type { TokenTags } from '../../src/permissions/end-user-scope';
import type { RawTree } from '../../src/permissions/types';

import { ChartType } from '../../src/charts/types';
import ChainedSQLQueryError from '../../src/permissions/errors/chained-sql-query-error';
import EmptySQLQueryError from '../../src/permissions/errors/empty-sql-query-error';
import NonSelectSQLQueryError from '../../src/permissions/errors/non-select-sql-query-error';
import { hashChartRequest, hashServerCharts } from '../../src/permissions/hash-chart';
import isSegmentQueryAllowedOnConnection from '../../src/permissions/is-segment-query-allowed-on-connection';
import isSegmentQueryAllowed from '../../src/permissions/is-segment-query-authorized';
import RenderingPermissionService from '../../src/permissions/rendering-permission';
import { PermissionLevel } from '../../src/permissions/types';
import verifySQLQuery from '../../src/permissions/verify-sql-query';
import ContextVariablesInjector from '../../src/utils/context-variables-injector';
import { FORCED_REFETCH_INTERVAL_IN_SECONDS } from '../../src/utils/refetch-throttle';
import * as factories from '../__factories__';
import userPermissionsFactory from '../__factories__/permissions/user-permission';

jest.mock('../../src/permissions/hash-chart', () => ({
  __esModule: true,
  hashServerCharts: jest.fn(),
  hashChartRequest: jest.fn(),
}));

jest.mock('../../src/permissions/is-segment-query-authorized', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('../../src/permissions/is-segment-query-allowed-on-connection', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('../../src/permissions/verify-sql-query', () => ({
  __esModule: true,
  default: jest.fn(),
}));

describe('RenderingPermissionService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  function setup() {
    const userPermission = userPermissionsFactory.mockAllMethods().build();
    const getUserInfoMock = userPermission.getUserInfo as jest.Mock;

    const options = {
      forestServerUrl: 'https://api.dev',
      envSecret: 'secret',
      isProduction: true,
      instantCacheRefresh: false,
      permissionsCacheDurationInSeconds: 1000,
      logger: jest.fn(),
    };

    const serverInterface = factories.forestAdminServerInterface.build();
    const renderingPermission = new RenderingPermissionService(
      options,
      userPermission,
      serverInterface,
    );

    const hashServerChartsMock = hashServerCharts as jest.Mock;
    const hashChartRequestMock = hashChartRequest as jest.Mock;
    const verifySQLQueryMock = verifySQLQuery as jest.Mock;
    const isSegmentQueryAllowedMock = isSegmentQueryAllowed as jest.Mock;
    const isSegmentQueryAllowedOnConnectionMock = isSegmentQueryAllowedOnConnection as jest.Mock;

    return {
      userPermission,
      renderingPermission,
      getUserInfoMock,
      serverInterface,
      hashServerChartsMock,
      hashChartRequestMock,
      verifySQLQueryMock,
      isSegmentQueryAllowedMock,
      isSegmentQueryAllowedOnConnectionMock,
      options,
    };
  }

  describe('scopeAppliesToRelatedRecords', () => {
    const fetchFlag = async (collections: Record<string, unknown>) => {
      const { renderingPermission, serverInterface } = setup();
      serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValue({ team: { id: 1, name: 'dream' }, collections, stats: [] });

      return renderingPermission.scopeAppliesToRelatedRecords({
        renderingId: '42',
        collectionName: 'books',
      });
    };

    it('should return true when the server flags the collection scope', async () => {
      expect(await fetchFlag({ books: { scope: null, appliesToRelatedRecords: true } })).toBe(true);
    });

    it('should return false when the server sends the flag off', async () => {
      expect(await fetchFlag({ books: { scope: null, appliesToRelatedRecords: false } })).toBe(
        false,
      );
    });

    it('should return false when the server sends no flag', async () => {
      expect(await fetchFlag({ books: { scope: null } })).toBe(false);
    });

    it('should return false when the collection is unknown', async () => {
      expect(await fetchFlag({})).toBe(false);
    });
  });

  describe('getScope', () => {
    it('should retrieve the users and rendering info, generate scope and return it', async () => {
      const { renderingPermission, getUserInfoMock, serverInterface, options } = setup();

      const scope = { field: 'title', operator: 'NotContains', value: '[test]' };
      const team = { id: 1, name: 'dream' };
      const renderingPermissions = {
        team,
        collections: {
          books: {
            scope,
          },
        },
        stats: {},
      };

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'janedoe@forestadmin.com',
        permissionLevel: 'Admin',
        tags: {},
        roleId: 33,
      };

      serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValueOnce(renderingPermissions);
      getUserInfoMock.mockResolvedValueOnce(userInfo);

      const expected: RawTree = { field: 'test', operator: 'equal', value: 'me' };
      jest.spyOn(ContextVariablesInjector, 'injectContextInFilter').mockReturnValue(expected);

      const actual = await renderingPermission.getScope({
        renderingId: '42',
        collectionName: 'books',
        userId: 42,
      });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
      expect(getUserInfoMock).toHaveBeenCalledWith(42);

      expect(ContextVariablesInjector.injectContextInFilter).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ team, user: userInfo }),
      );

      expect(actual).toBe(expected);
    });

    it('should retry to get the permissions if a collection does not exist', async () => {
      const { renderingPermission, getUserInfoMock, serverInterface, options } = setup();

      const scope = { field: 'title', operator: 'NotContains', value: '[test]' };
      const team = { id: 1, name: 'dream' };
      const renderingPermissions1 = {
        team,
        collections: {},
        stats: {},
      };
      const renderingPermissions2 = {
        team,
        collections: {
          books: {
            scope,
          },
        },
        stats: {},
      };

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'janedoe@forestadmin.com',
        permissionLevel: 'Admin',
        tags: {},
        roleId: 33,
      };

      serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValueOnce(renderingPermissions1)
        .mockResolvedValueOnce(renderingPermissions2);
      getUserInfoMock.mockResolvedValue(userInfo);

      const expected: RawTree = { field: 'test', operator: 'equal', value: 'me' };
      jest.spyOn(ContextVariablesInjector, 'injectContextInFilter').mockReturnValueOnce(expected);

      const actual = await renderingPermission.getScope({
        renderingId: '42',
        collectionName: 'books',
        userId: '42',
      });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
      expect(getUserInfoMock).toHaveBeenCalledWith('42');

      expect(ContextVariablesInjector.injectContextInFilter).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ team, user: userInfo }),
      );

      expect(actual).toBe(expected);
    });

    it('should not retry more than once', async () => {
      const { renderingPermission, getUserInfoMock, serverInterface } = setup();

      const team = { id: 1, name: 'dream' };
      const renderingPermissions = {
        team,
        collections: {},
        stats: {},
      };

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'janedoe@forestadmin.com',
        permissionLevel: 'Admin',
        tags: {},
        roleId: 33,
      };

      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(renderingPermissions);
      getUserInfoMock.mockResolvedValue(userInfo);

      const expected: RawTree = { field: 'test', operator: 'equal', value: 'me' };
      jest.spyOn(ContextVariablesInjector, 'injectContextInFilter').mockReturnValue(expected);

      const actual = await renderingPermission.getScope({
        renderingId: '42',
        collectionName: 'books',
        userId: 42,
      });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);

      expect(ContextVariablesInjector.injectContextInFilter).not.toHaveBeenCalled();

      expect(actual).toBe(null);
    });
  });

  describe('getScope with the caller token tags', () => {
    const MATCH_NONE = { aggregator: 'or', conditions: [] };
    const team = { id: 7, name: 'dream' };
    const userInfo = {
      id: 42,
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'janedoe@forestadmin.com',
      permissionLevel: 'User',
      tags: {
        region: 'eu',
        regions: 'eu, us',
        endUserId: 'near-miss',
        'endUser.id': 'from-the-record',
      },
      roleId: 33,
    };

    beforeEach(() => {
      jest.restoreAllMocks();
    });

    function setupScope(scope: unknown) {
      const context = setup();
      context.serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValue({ team, collections: { books: { scope } }, stats: {} });
      context.getUserInfoMock.mockResolvedValue(userInfo);

      return context;
    }

    const getScope = (renderingPermission: RenderingPermissionService, tokenTags?: unknown) =>
      renderingPermission.getScope({
        renderingId: 1,
        collectionName: 'books',
        userId: 42,
        tokenTags: tokenTags as TokenTags,
      });

    it('resolves an endUser variable from the token tag of the same name', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        field: 'customerId',
        operator: 'equal',
        value: '42',
      });
    });

    it('matches no record when the token carries no tag the scope names', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.accountId': '7' })).toEqual(MATCH_NONE);
    });

    it('matches no record when the caller passes no token tags, whatever the user record holds', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      expect(await getScope(renderingPermission)).toEqual(MATCH_NONE);
    });

    describe('with tags in the list form a signed token carries', () => {
      const scope = {
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      };

      it('resolves an endUser variable from the entry of the same key', async () => {
        const { renderingPermission } = setupScope(scope);

        // The exact tags agent-client's toAgentTokenClaims signs for { 'endUser.id': '42', role: 'x' }.
        const tags = [
          { key: 'endUser.id', value: '42' },
          { key: 'role', value: 'x' },
        ];

        expect(await getScope(renderingPermission, tags)).toEqual({ ...scope, value: '42' });
      });

      it('sends an endUser value under in as a one-value list', async () => {
        const { renderingPermission } = setupScope({ ...scope, operator: 'in' });

        expect(
          await getScope(renderingPermission, [{ key: 'endUser.id', value: '42,43' }]),
        ).toEqual({ ...scope, operator: 'in', value: ['42,43'] });
      });

      it.each([[[]], [[{ key: 'endUser.accountId', value: '7' }]]])(
        'matches no record when no entry carries the tag the scope names: %j',
        async tags => {
          const { renderingPermission } = setupScope(scope);

          expect(await getScope(renderingPermission, tags)).toEqual(MATCH_NONE);
        },
      );

      it.each([
        null,
        42,
        'endUser.id',
        ['endUser.id', '42'],
        { value: '42' },
        { key: 7, value: '42' },
      ])('matches no record when the only entry is malformed: %j', async entry => {
        const { renderingPermission } = setupScope(scope);

        expect(await getScope(renderingPermission, [entry])).toEqual(MATCH_NONE);
      });

      it('reads a well-formed entry beside malformed ones', async () => {
        const { renderingPermission } = setupScope(scope);

        expect(
          await getScope(renderingPermission, [
            null,
            { key: 7 },
            { key: 'endUser.id', value: '42' },
          ]),
        ).toEqual({ ...scope, value: '42' });
      });

      it('matches no record when two entries give the same key different values', async () => {
        const { renderingPermission } = setupScope(scope);

        const tags = [
          { key: 'endUser.id', value: '42' },
          { key: 'endUser.id', value: '43' },
        ];

        expect(await getScope(renderingPermission, tags)).toEqual(MATCH_NONE);
      });

      it('reads a key repeated with the same value', async () => {
        const { renderingPermission } = setupScope(scope);

        const tags = [
          { key: 'endUser.id', value: '42' },
          { key: 'endUser.id', value: '42' },
        ];

        expect(await getScope(renderingPermission, tags)).toEqual({ ...scope, value: '42' });
      });
    });

    it.each(['', '   '])('matches no record when the token tag is %p', async tagValue => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'in',
        value: '{{currentUser.tags.endUser.id}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.id': tagValue })).toEqual(MATCH_NONE);
    });

    it('matches no record when the missing tag sits in a nested branch beside other conditions', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'or',
        conditions: [
          { field: 'isPublic', operator: 'equal', value: true },
          {
            aggregator: 'and',
            conditions: [
              { field: 'teamId', operator: 'equal', value: '{{currentUser.team.id}}' },
              {
                field: 'accountId',
                operator: 'equal',
                value: '{{currentUser.tags.endUser.accountId}}',
              },
            ],
          },
        ],
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual(MATCH_NONE);
    });

    it('matches no record when only the second endUser tag the scope names is missing', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'or',
        conditions: [
          { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
          {
            field: 'accountId',
            operator: 'equal',
            value: '{{currentUser.tags.endUser.accountId}}',
          },
        ],
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual(MATCH_NONE);
    });

    it('keeps a null condition for the agent to refuse', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'and',
        conditions: [
          null,
          { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
        ],
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        aggregator: 'and',
        conditions: [null, { field: 'customerId', operator: 'equal', value: '42' }],
      });
    });

    it('logs which tag was missing, without its value, when the scope matches no record', async () => {
      const { renderingPermission, options } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      await getScope(renderingPermission, {});

      expect(options.logger).toHaveBeenCalledWith(
        'Debug',
        'Scope of books on rendering 1 matches no record: the token carries no endUser.id tag, or a blank one',
      );
    });

    it('reads the team from the user record and the endUser attribute from the token', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'and',
        conditions: [
          { field: 'teamId', operator: 'equal', value: '{{currentUser.team.id}}' },
          {
            field: 'accountId',
            operator: 'equal',
            value: '{{currentUser.tags.endUser.accountId}}',
          },
        ],
      });

      expect(await getScope(renderingPermission, { 'endUser.accountId': 'acc-9' })).toEqual({
        aggregator: 'and',
        conditions: [
          { field: 'teamId', operator: 'equal', value: '7' },
          { field: 'accountId', operator: 'equal', value: 'acc-9' },
        ],
      });
    });

    it('keeps reading the team and the other tags from the user record when the token holds tags of the same name', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'and',
        conditions: [
          { field: 'teamId', operator: 'equal', value: '{{currentUser.team.id}}' },
          { field: 'region', operator: 'equal', value: '{{currentUser.tags.region}}' },
          { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
        ],
      });

      expect(
        await getScope(renderingPermission, { team: 'x', region: 'us', 'endUser.id': '42' }),
      ).toEqual({
        aggregator: 'and',
        conditions: [
          { field: 'teamId', operator: 'equal', value: '7' },
          { field: 'region', operator: 'equal', value: 'eu' },
          { field: 'customerId', operator: 'equal', value: '42' },
        ],
      });
    });

    it('leaves a scope naming no endUser variable as it is today, token tags or not', async () => {
      const scope = { field: 'region', operator: 'equal', value: '{{currentUser.tags.region}}' };
      const { renderingPermission } = setupScope(scope);

      expect(await getScope(renderingPermission, { region: 'us' })).toEqual({
        ...scope,
        value: 'eu',
      });
      expect(await getScope(renderingPermission)).toEqual({ ...scope, value: 'eu' });
    });

    it.each(['in', 'not_in', 'includes_all', 'includes_none'])(
      'sends the endUser value as a one-value list under %s, so a comma never splits it',
      async operator => {
        const { renderingPermission } = setupScope({
          field: 'customerId',
          operator,
          value: '{{currentUser.tags.endUser.id}}',
        });

        expect(await getScope(renderingPermission, { 'endUser.id': '42,43' })).toEqual({
          field: 'customerId',
          operator,
          value: ['42,43'],
        });
      },
    );

    it('keeps each endUser value one element of a list written beside other elements', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'in',
        value:
          '{{currentUser.tags.endUser.id}}, 5,{{currentUser.team.id}},{{currentUser.tags.endUser.alt}}',
      });

      expect(
        await getScope(renderingPermission, { 'endUser.id': '42,43', 'endUser.alt': 'x,y' }),
      ).toEqual({ field: 'customerId', operator: 'in', value: ['42,43', '5', '7', 'x,y'] });
    });

    it('keeps an element with an endUser variable inside longer text one element', async () => {
      const scope = {
        field: 'account',
        operator: 'in',
        value: 'acct-{{currentUser.tags.endUser.id}}',
      };
      const { renderingPermission } = setupScope(scope);

      expect(await getScope(renderingPermission, { 'endUser.id': 'a,acct-b' })).toEqual({
        ...scope,
        value: ['acct-a,acct-b'],
      });
    });

    it('splits and trims a user-record value holding commas in a list that names an endUser tag', async () => {
      const { renderingPermission } = setupScope({
        field: 'region',
        operator: 'not_in',
        value: '{{currentUser.tags.regions}},{{currentUser.tags.endUser.region}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.region': 'fr,de' })).toEqual({
        field: 'region',
        operator: 'not_in',
        value: ['eu', 'us', 'fr,de'],
      });
    });

    it('keeps the leaves that are not text as they are while it resolves an endUser scope', async () => {
      const { renderingPermission } = setupScope({
        aggregator: 'or',
        conditions: [
          { field: 'isPublic', operator: 'equal', value: true },
          { field: 'rank', operator: 'greater_than', value: 3 },
          { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
        ],
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        aggregator: 'or',
        conditions: [
          { field: 'isPublic', operator: 'equal', value: true },
          { field: 'rank', operator: 'greater_than', value: 3 },
          { field: 'customerId', operator: 'equal', value: '42' },
        ],
      });
    });

    it.each(['{{currentUser.tags.endUserId}}', '{{currentUser.tags.endUser}}'])(
      'reads %s from the user record, since it is not an endUser tag',
      async value => {
        const scope = { field: 'customerId', operator: 'equal', value };
        const { renderingPermission } = setupScope(scope);
        const expected = value.includes('endUserId') ? 'near-miss' : 'undefined';

        expect(await getScope(renderingPermission, { endUserId: 'from-the-token' })).toEqual({
          ...scope,
          value: expected,
        });
      },
    );

    it('keeps a list naming no endUser variable a text the agent splits, as today', async () => {
      const scope = { field: 'region', operator: 'in', value: '{{currentUser.tags.region}},us' };
      const { renderingPermission } = setupScope(scope);

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        ...scope,
        value: 'eu,us',
      });
    });

    it('resolves a number token tag as its text', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.id': 42 })).toEqual({
        field: 'customerId',
        operator: 'equal',
        value: '42',
      });
    });

    it.each([NaN, Infinity, true, null, { id: 42 }])(
      'matches no record when the token tag is %p, neither a text nor a finite number',
      async tagValue => {
        const { renderingPermission } = setupScope({
          field: 'customerId',
          operator: 'equal',
          value: '{{currentUser.tags.endUser.id}}',
        });

        expect(await getScope(renderingPermission, { 'endUser.id': tagValue })).toEqual(MATCH_NONE);
      },
    );

    it('injects an endUser value inside a longer text verbatim', async () => {
      const { renderingPermission } = setupScope({
        field: 'reference',
        operator: 'equal',
        value: 'ref-{{currentUser.tags.endUser.id}}-{{currentUser.team.id}}',
      });

      expect(await getScope(renderingPermission, { 'endUser.id': "$&$'$`" })).toEqual({
        field: 'reference',
        operator: 'equal',
        value: "ref-$&$'$`-7",
      });
    });

    it('never injects a variable written inside an endUser value', async () => {
      const { renderingPermission } = setupScope({
        field: 'reference',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}{{currentUser.email}}',
      });

      expect(
        await getScope(renderingPermission, { 'endUser.id': '{{currentUser.email}}' }),
      ).toEqual({
        field: 'reference',
        operator: 'equal',
        value: '{{currentUser.email}}janedoe@forestadmin.com',
      });
    });

    it('reads an endUser variable written with spaces inside the braces from the token too', async () => {
      const { renderingPermission } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{ currentUser.tags.endUser.id }}',
      });

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        field: 'customerId',
        operator: 'equal',
        value: '42',
      });
      expect(await getScope(renderingPermission)).toEqual(MATCH_NONE);
    });

    it('returns each end user their own scope for the same user and collection', async () => {
      const { renderingPermission, serverInterface } = setupScope({
        field: 'customerId',
        operator: 'equal',
        value: '{{currentUser.tags.endUser.id}}',
      });

      const [first, second] = await Promise.all([
        getScope(renderingPermission, { 'endUser.id': '1' }),
        getScope(renderingPermission, { 'endUser.id': '2' }),
      ]);
      const third = await getScope(renderingPermission, { 'endUser.id': '1' });

      expect([first, second, third]).toEqual([
        { field: 'customerId', operator: 'equal', value: '1' },
        { field: 'customerId', operator: 'equal', value: '2' },
        { field: 'customerId', operator: 'equal', value: '1' },
      ]);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(1);
    });

    it('keeps the token tags when it refetches a rendering that did not know the collection', async () => {
      const { renderingPermission, serverInterface, getUserInfoMock } = setup();
      serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValueOnce({ team, collections: {}, stats: {} })
        .mockResolvedValueOnce({
          team,
          collections: {
            books: {
              scope: {
                field: 'customerId',
                operator: 'equal',
                value: '{{currentUser.tags.endUser.id}}',
              },
            },
          },
          stats: {},
        });
      getUserInfoMock.mockResolvedValue(userInfo);

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toEqual({
        field: 'customerId',
        operator: 'equal',
        value: '42',
      });
    });

    it('returns null when the collection has no scope, token tags or not', async () => {
      const { renderingPermission } = setupScope(null);

      expect(await getScope(renderingPermission, { 'endUser.id': '42' })).toBeNull();
    });
  });

  describe('getUser', () => {
    it('should return the user info', async () => {
      const { renderingPermission, getUserInfoMock } = setup();
      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'janedoe@forestadmin.com',
        permissionLevel: 'Admin',
        tags: {},
        roleId: 33,
      };

      getUserInfoMock.mockResolvedValueOnce(userInfo);

      const user = await renderingPermission.getUser(123);

      expect(getUserInfoMock).toHaveBeenCalledWith(123);
      expect(user).toBe(userInfo);
    });
  });

  describe('getTeam', () => {
    it('should return the team', async () => {
      const { renderingPermission, serverInterface, options } = setup();

      const team = {
        name: 'team 1',
        id: 23,
      };
      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValueOnce({
        collections: {},
        stats: {},
        team,
      });

      const teamReceived = await renderingPermission.getTeam(123);

      expect(teamReceived).toBe(team);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(123, options);
    });
  });

  describe('canExecuteChart', () => {
    it.each([PermissionLevel.Admin, PermissionLevel.Developer, PermissionLevel.Editor])(
      'should return true if the user is a %d',
      async permissionLevel => {
        const { renderingPermission, getUserInfoMock, serverInterface, options } = setup();

        const userInfo = {
          id: 42,
          firstName: 'Jane',
          lastName: 'Doe',
          email: 'jane@forest.com',
          permissionLevel,
        };

        getUserInfoMock.mockResolvedValue(userInfo);

        serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
          collections: {},
          stats: {},
          team: {},
        });

        const result = await renderingPermission.canExecuteChart({
          renderingId: 60,
          chartRequest: {
            type: ChartType.Value,
            sourceCollectionName: 'jedi',
            aggregateFieldName: 'strength',
            aggregator: 'Sum',
          },
          userId: 42,
        });

        expect(result).toBe(true);

        expect(getUserInfoMock).toHaveBeenCalledWith(42);
        expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
      },
    );

    describe('when the user is a simple user', () => {
      it('should return true if the chart is available in the list of defined charts', async () => {
        const {
          renderingPermission,
          getUserInfoMock,
          serverInterface,
          options,
          hashServerChartsMock,
          hashChartRequestMock,
        } = setup();

        const userInfo = {
          id: 42,
          firstName: 'Jane',
          lastName: 'Doe',
          email: 'jane@forest.com',
          permissionLevel: PermissionLevel.User,
        };

        getUserInfoMock.mockResolvedValue(userInfo);

        const stats = { lines: [{ type: 'Line' }] };
        serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
          collections: {},
          stats,
          team: {},
        });
        hashServerChartsMock.mockReturnValue(new Set(['HASH']));
        hashChartRequestMock.mockReturnValue('HASH');

        const result = await renderingPermission.canExecuteChart({
          renderingId: 60,
          chartRequest: {
            type: ChartType.Value,
            sourceCollectionName: 'jedi',
            aggregateFieldName: 'strength',
            aggregator: 'Sum',
          },
          userId: 42,
        });

        expect(result).toBe(true);

        expect(getUserInfoMock).toHaveBeenCalledWith(42);
        expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
        expect(hashChartRequestMock).toHaveBeenCalledWith({
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        });
        expect(hashServerChartsMock).toHaveBeenCalledWith(stats);
      });

      describe('with a query chart', () => {
        describe('when the query is empty', () => {
          it('should throw an error', async () => {
            const {
              renderingPermission,
              getUserInfoMock,
              serverInterface,
              options,
              hashServerChartsMock,
              hashChartRequestMock,
              verifySQLQueryMock,
            } = setup();

            const userInfo = {
              id: 42,
              firstName: 'Jane',
              lastName: 'Doe',
              email: 'jane@forest.com',
              permissionLevel: PermissionLevel.User,
            };

            getUserInfoMock.mockResolvedValue(userInfo);
            verifySQLQueryMock.mockRejectedValue(new EmptySQLQueryError());

            const stats = { queries: [{ type: 'Value', query: '  ' }] };
            serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
              collections: {},
              stats,
              team: {},
            });
            hashServerChartsMock.mockReturnValue(new Set(['HASH']));
            hashChartRequestMock.mockReturnValue('HASH');

            const result = renderingPermission.canExecuteChart({
              renderingId: 60,
              chartRequest: {
                type: ChartType.Value,
                query: '  ',
              },
              userId: 42,
            });

            await expect(result).rejects.toThrow(EmptySQLQueryError);

            expect(getUserInfoMock).toHaveBeenCalledWith(42);
            expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
            expect(hashChartRequestMock).toHaveBeenCalledWith({
              type: ChartType.Value,
              query: '  ',
            });
            expect(hashServerChartsMock).toHaveBeenCalledWith(stats);
          });
        });

        describe('when the query is chained', () => {
          it('should throw an error', async () => {
            const {
              renderingPermission,
              getUserInfoMock,
              serverInterface,
              options,
              hashServerChartsMock,
              hashChartRequestMock,
              verifySQLQueryMock,
            } = setup();

            const userInfo = {
              id: 42,
              firstName: 'Jane',
              lastName: 'Doe',
              email: 'jane@forest.com',
              permissionLevel: PermissionLevel.User,
            };

            getUserInfoMock.mockResolvedValue(userInfo);
            verifySQLQueryMock.mockRejectedValue(new ChainedSQLQueryError());

            const stats = { queries: [{ type: 'Value', query: '  ' }] };
            serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
              collections: {},
              stats,
              team: {},
            });
            hashServerChartsMock.mockReturnValue(new Set(['HASH']));
            hashChartRequestMock.mockReturnValue('HASH');

            const result = renderingPermission.canExecuteChart({
              renderingId: 60,
              chartRequest: {
                type: ChartType.Value,
                query: 'SELECT count(*) as value FROM jedis; SELECT count(*) as value FROM siths;',
              },
              userId: 42,
            });

            await expect(result).rejects.toThrow(ChainedSQLQueryError);

            expect(getUserInfoMock).toHaveBeenCalledWith(42);
            expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
            expect(hashChartRequestMock).toHaveBeenCalledWith({
              type: ChartType.Value,
              query: 'SELECT count(*) as value FROM jedis; SELECT count(*) as value FROM siths;',
            });
            expect(hashServerChartsMock).toHaveBeenCalledWith(stats);
          });
        });

        describe('when the query is an update', () => {
          it('should throw an error', async () => {
            const {
              renderingPermission,
              getUserInfoMock,
              serverInterface,
              options,
              hashServerChartsMock,
              hashChartRequestMock,
              verifySQLQueryMock,
            } = setup();

            const userInfo = {
              id: 42,
              firstName: 'Jane',
              lastName: 'Doe',
              email: 'jane@forest.com',
              permissionLevel: PermissionLevel.User,
            };

            getUserInfoMock.mockResolvedValue(userInfo);
            verifySQLQueryMock.mockRejectedValue(new NonSelectSQLQueryError());

            const stats = { queries: [{ type: 'Value', query: '  ' }] };
            serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
              collections: {},
              stats,
              team: {},
            });
            hashServerChartsMock.mockReturnValue(new Set(['HASH']));
            hashChartRequestMock.mockReturnValue('HASH');

            const result = renderingPermission.canExecuteChart({
              renderingId: 60,
              chartRequest: {
                type: ChartType.Value,
                query: 'UPDATE jedis SET padawan_id = ?',
              },
              userId: 42,
            });

            await expect(result).rejects.toThrow(NonSelectSQLQueryError);

            expect(getUserInfoMock).toHaveBeenCalledWith(42);
            expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
            expect(hashChartRequestMock).toHaveBeenCalledWith({
              type: ChartType.Value,
              query: 'UPDATE jedis SET padawan_id = ?',
            });
            expect(hashServerChartsMock).toHaveBeenCalledWith(stats);
          });
        });
      });

      describe('when the user is not allowed with the first permissions', () => {
        it('should invalidate the cache and load permissions again', async () => {
          const {
            renderingPermission,
            getUserInfoMock,
            serverInterface,
            options,
            hashServerChartsMock,
            hashChartRequestMock,
          } = setup();

          const userInfo = {
            id: 42,
            firstName: 'Jane',
            lastName: 'Doe',
            email: 'jane@forest.com',
            permissionLevel: PermissionLevel.User,
          };

          getUserInfoMock.mockResolvedValue(userInfo);

          const stats1 = { lines: [{ type: 'Line' }] };
          const stats2 = { lines: [{ type: 'Line' }] };
          serverInterface.getRenderingPermissions = jest
            .fn()
            .mockResolvedValueOnce({
              collections: {},
              stats: stats1,
              team: {},
            })
            .mockResolvedValueOnce({
              collections: {},
              stats: stats2,
              team: {},
            });
          hashServerChartsMock.mockReturnValueOnce(new Set(['HASH1']));
          hashServerChartsMock.mockReturnValueOnce(new Set(['HASH2']));
          hashChartRequestMock.mockReturnValue('HASH2');

          const result = await renderingPermission.canExecuteChart({
            renderingId: 60,
            chartRequest: {
              type: ChartType.Value,
              sourceCollectionName: 'jedi',
              aggregateFieldName: 'strength',
              aggregator: 'Sum',
            },
            userId: 42,
          });

          expect(result).toBe(true);

          expect(getUserInfoMock).toHaveBeenCalledWith(42);
          expect(getUserInfoMock).toHaveBeenCalledTimes(2);
          expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
          expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);

          expect(hashChartRequestMock).toHaveBeenCalledWith({
            type: ChartType.Value,
            sourceCollectionName: 'jedi',
            aggregateFieldName: 'strength',
            aggregator: 'Sum',
          });

          expect(hashServerChartsMock).toHaveBeenCalledWith(stats1);
          expect(hashServerChartsMock).toHaveBeenCalledWith(stats2);
          expect(hashServerChartsMock).toHaveBeenCalledTimes(2);
        });

        it('should return false if the user is still not allowed after 2nd load', async () => {
          const {
            renderingPermission,
            getUserInfoMock,
            serverInterface,
            options,
            hashServerChartsMock,
            hashChartRequestMock,
          } = setup();

          const userInfo = {
            id: 42,
            firstName: 'Jane',
            lastName: 'Doe',
            email: 'jane@forest.com',
            permissionLevel: PermissionLevel.User,
          };

          getUserInfoMock.mockResolvedValue(userInfo);

          const stats = { lines: [{ type: 'Line' }] };
          serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
            collections: {},
            stats,
            team: {},
          });
          hashServerChartsMock.mockReturnValue(new Set(['HASH1']));
          hashChartRequestMock.mockReturnValue('HASH2');

          const result = await renderingPermission.canExecuteChart({
            renderingId: 60,
            chartRequest: {
              type: ChartType.Value,
              sourceCollectionName: 'jedi',
              aggregateFieldName: 'strength',
              aggregator: 'Sum',
            },
            userId: 42,
          });

          expect(result).toBe(false);

          expect(getUserInfoMock).toHaveBeenCalledWith(42);
          expect(getUserInfoMock).toHaveBeenCalledTimes(2);
          expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(60, options);
          expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);

          expect(hashChartRequestMock).toHaveBeenCalledWith({
            type: ChartType.Value,
            sourceCollectionName: 'jedi',
            aggregateFieldName: 'strength',
            aggregator: 'Sum',
          });

          expect(hashServerChartsMock).toHaveBeenCalledWith(stats);
          expect(hashServerChartsMock).toHaveBeenCalledTimes(2);
        });
      });
    });
  });

  describe('invalidateCache', () => {
    it('should invalidate the cache', async () => {
      const {
        renderingPermission,
        getUserInfoMock,
        serverInterface,
        hashServerChartsMock,
        hashChartRequestMock,
      } = setup();

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@forest.com',
        permissionLevel: PermissionLevel.User,
      };

      getUserInfoMock.mockResolvedValue(userInfo);

      const stats = { lines: [{ type: 'Line' }] };
      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
        collections: {},
        stats,
        team: {},
      });
      hashServerChartsMock.mockReturnValue(new Set(['HASH']));
      hashChartRequestMock.mockReturnValue('HASH');

      const result1 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      renderingPermission.invalidateCache(60);

      const result2 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });
      expect(result1).toBe(true);
      expect(result2).toBe(true);

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should not invalidate the cache of other renderings', async () => {
      const {
        renderingPermission,
        getUserInfoMock,
        serverInterface,
        hashServerChartsMock,
        hashChartRequestMock,
      } = setup();

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@forest.com',
        permissionLevel: PermissionLevel.User,
      };

      getUserInfoMock.mockResolvedValue(userInfo);

      const stats = { lines: [{ type: 'Line' }] };
      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
        collections: {},
        stats,
        team: {},
      });
      hashServerChartsMock.mockReturnValue(new Set(['HASH']));
      hashChartRequestMock.mockReturnValue('HASH');

      const result1 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      renderingPermission.invalidateCache(666);

      const result2 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });
      expect(result1).toBe(true);
      expect(result2).toBe(true);

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(1);
    });
  });

  describe('invalidateAllCache', () => {
    it('should invalidate the cache for all renderings', async () => {
      const {
        renderingPermission,
        getUserInfoMock,
        serverInterface,
        hashServerChartsMock,
        hashChartRequestMock,
      } = setup();

      const userInfo = {
        id: 42,
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@forest.com',
        permissionLevel: PermissionLevel.User,
      };

      getUserInfoMock.mockResolvedValue(userInfo);

      const stats = { lines: [{ type: 'Line' }] };
      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue({
        collections: {},
        stats,
        team: {},
      });
      hashServerChartsMock.mockReturnValue(new Set(['HASH']));
      hashChartRequestMock.mockReturnValue('HASH');

      const resultA1 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      const resultB1 = await renderingPermission.canExecuteChart({
        renderingId: 63,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      renderingPermission.invalidateAllCache();

      const resultA2 = await renderingPermission.canExecuteChart({
        renderingId: 60,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      const resultB2 = await renderingPermission.canExecuteChart({
        renderingId: 63,
        chartRequest: {
          type: ChartType.Value,
          sourceCollectionName: 'jedi',
          aggregateFieldName: 'strength',
          aggregator: 'Sum',
        },
        userId: 42,
      });

      expect(resultA1).toBe(true);
      expect(resultA2).toBe(true);
      expect(resultB1).toBe(true);
      expect(resultB2).toBe(true);

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(4);
    });
  });

  describe('canExecuteSegmentQuery', () => {
    it('should return true if the segment query is allowed', async () => {
      const {
        renderingPermission,
        serverInterface,
        verifySQLQueryMock,
        isSegmentQueryAllowedMock,
        isSegmentQueryAllowedOnConnectionMock,
        options,
      } = setup();

      const actorsPermissions = {
        segments: [{ query: 'foo' }],
        scopes: [],
      };

      const permissions = {
        team: { id: 33 },
        collections: {
          actors: actorsPermissions,
        },
        stats: {},
      };

      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(permissions);
      verifySQLQueryMock.mockReturnValue(true);
      isSegmentQueryAllowedMock.mockReturnValue(true);
      isSegmentQueryAllowedOnConnectionMock.mockReturnValue(false);

      const result = await renderingPermission.canExecuteSegmentQuery({
        renderingId: 42,
        collectionName: 'actors',
        segmentQuery: 'SELECT * from actors',
        userId: 21,
      });

      expect(result).toBe(true);

      expect(isSegmentQueryAllowedMock).toHaveBeenCalledWith(
        'SELECT * from actors',
        actorsPermissions.segments,
      );
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
    });

    it.each([PermissionLevel.Admin, PermissionLevel.Developer, PermissionLevel.Editor])(
      'should return true if the user has permission level %s',
      async permissionLevel => {
        const { renderingPermission, getUserInfoMock, verifySQLQueryMock, serverInterface } =
          setup();

        const permissions = {
          team: { id: 33 },
          collections: {
            actors: {},
          },
          stats: {},
        };

        verifySQLQueryMock.mockReturnValue(true);
        serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(permissions);

        const userInfo = {
          id: 42,
          firstName: 'Jane',
          lastName: 'Doe',
          email: 'jane@forest.com',
          permissionLevel,
        };

        getUserInfoMock.mockResolvedValue(userInfo);

        const result = await renderingPermission.canExecuteSegmentQuery({
          renderingId: 42,
          collectionName: 'actors',
          segmentQuery: 'SELECT * from actors',
          userId: 21,
        });

        expect(result).toBe(true);

        expect(getUserInfoMock).toHaveBeenCalledWith(21);
      },
    );

    it('should return false if the collection does not have an entry in permissions', async () => {
      const {
        renderingPermission,
        serverInterface,
        isSegmentQueryAllowedMock,
        isSegmentQueryAllowedOnConnectionMock,
        options,
      } = setup();

      const permissions = {
        team: { id: 33 },
        collections: {},
        stats: {},
      };

      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(permissions);

      const result = await renderingPermission.canExecuteSegmentQuery({
        renderingId: 42,
        collectionName: 'actors',
        segmentQuery: 'SELECT * from actors',
        userId: 21,
      });

      expect(result).toBe(false);

      expect(isSegmentQueryAllowedMock).not.toHaveBeenCalled();
      expect(isSegmentQueryAllowedOnConnectionMock).not.toHaveBeenCalled();
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
    });

    it('should return false if the query is not allowed', async () => {
      const {
        renderingPermission,
        serverInterface,
        verifySQLQueryMock,
        isSegmentQueryAllowedMock,
        isSegmentQueryAllowedOnConnectionMock,
        options,
      } = setup();

      const actorsPermissions = {
        segments: [{ query: 'foo' }],
        scopes: [],
      };

      const permissions = {
        team: { id: 33 },
        collections: {
          actors: actorsPermissions,
        },
        stats: {},
      };

      serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(permissions);
      verifySQLQueryMock.mockReturnValue(true);
      isSegmentQueryAllowedMock.mockReturnValue(false);
      isSegmentQueryAllowedOnConnectionMock.mockReturnValue(false);

      const result = await renderingPermission.canExecuteSegmentQuery({
        renderingId: 42,
        collectionName: 'actors',
        segmentQuery: 'SELECT * from actors',
        userId: 21,
      });

      expect(result).toBe(false);

      expect(isSegmentQueryAllowedMock).toHaveBeenCalledWith(
        'SELECT * from actors',
        actorsPermissions.segments,
      );
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
    });

    it('should refresh the cache if the query is not allowed', async () => {
      const {
        renderingPermission,
        serverInterface,
        isSegmentQueryAllowedMock,
        isSegmentQueryAllowedOnConnectionMock,
        verifySQLQueryMock,
        options,
      } = setup();

      const actorsPermissions1 = {
        segments: [{ query: 'foo' }],
        scopes: [],
      };

      const permissions1 = {
        team: { id: 33 },
        collections: {
          actors: actorsPermissions1,
        },
        stats: {},
      };

      const actorsPermissions2 = {
        segments: [{ query: 'bar' }],
        scopes: [],
      };

      const permissions2 = {
        team: { id: 33 },
        collections: {
          actors: actorsPermissions2,
        },
        stats: {},
      };

      serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValueOnce(permissions1)
        .mockResolvedValueOnce(permissions2);
      isSegmentQueryAllowedMock.mockReturnValueOnce(false).mockReturnValueOnce(true);
      isSegmentQueryAllowedOnConnectionMock.mockReturnValue(false);
      verifySQLQueryMock.mockReturnValue(true);

      const result = await renderingPermission.canExecuteSegmentQuery({
        renderingId: 42,
        collectionName: 'actors',
        segmentQuery: 'SELECT * from actors',
        userId: 21,
      });

      expect(result).toBe(true);

      expect(isSegmentQueryAllowedMock).toHaveBeenCalledTimes(2);
      expect(isSegmentQueryAllowedMock).toHaveBeenCalledWith(
        'SELECT * from actors',
        actorsPermissions2.segments,
      );
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
    });

    describe('when connectionName is present', () => {
      it('should return true if the segment query is allowed', async () => {
        const {
          renderingPermission,
          serverInterface,
          verifySQLQueryMock,
          isSegmentQueryAllowedMock,
          isSegmentQueryAllowedOnConnectionMock,
          options,
        } = setup();

        const actorsPermissions = {
          liveQuerySegments: [{ query: 'foo', connectionName: 'main' }],
        };

        const permissions = {
          team: { id: 33 },
          collections: {
            actors: actorsPermissions,
          },
          stats: {},
        };

        serverInterface.getRenderingPermissions = jest.fn().mockResolvedValue(permissions);
        isSegmentQueryAllowedOnConnectionMock.mockReturnValue(true);
        isSegmentQueryAllowedMock.mockReturnValue(true);
        verifySQLQueryMock.mockReturnValue(true);

        const result = await renderingPermission.canExecuteSegmentQuery({
          renderingId: 42,
          collectionName: 'actors',
          connectionName: 'main',
          segmentQuery: 'SELECT * from actors',
          userId: 21,
        });

        expect(result).toBe(true);

        expect(isSegmentQueryAllowedOnConnectionMock).toHaveBeenCalledWith(
          actorsPermissions,
          'SELECT * from actors',
          'main',
        );
        expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(42, options);
      });
    });
  });

  describe('when permissions are denied repeatedly', () => {
    const deniedPermissions = { team: { id: 33 }, collections: {}, stats: {} };

    function setupDenied() {
      const context = setup();
      context.serverInterface.getRenderingPermissions = jest
        .fn()
        .mockResolvedValue(deniedPermissions);
      context.hashServerChartsMock.mockReturnValue(new Set());
      context.hashChartRequestMock.mockReturnValue('HASH');

      jest.useFakeTimers();
      jest.setSystemTime(0);

      return context;
    }

    const chartRequest = {
      type: ChartType.Value,
      sourceCollectionName: 'jedi',
      aggregateFieldName: 'strength',
      aggregator: 'Sum',
    } as const;

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should refetch the scope at most once within the refetch interval', async () => {
      const { renderingPermission, serverInterface } = setupDenied();

      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });
      jest.setSystemTime(FORCED_REFETCH_INTERVAL_IN_SECONDS * 1000 - 1);
      const scope = await renderingPermission.getScope({
        renderingId: 42,
        collectionName: 'books',
        userId: 1,
      });

      expect(scope).toBeNull();
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should refetch the scope of another collection within the refetch interval', async () => {
      const { renderingPermission, serverInterface } = setupDenied();

      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });
      await renderingPermission.getScope({ renderingId: 42, collectionName: 'authors', userId: 1 });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(3);
    });

    it('should answer concurrent scope denials from the single refetch', async () => {
      const { renderingPermission, serverInterface } = setupDenied();
      const scope = { field: 'title', operator: 'Present' } as RawTree;
      (serverInterface.getRenderingPermissions as jest.Mock)
        .mockResolvedValueOnce(deniedPermissions)
        .mockResolvedValueOnce({ ...deniedPermissions, collections: { books: { scope } } });
      jest.spyOn(ContextVariablesInjector, 'injectContextInFilter').mockReturnValue(scope);

      const results = await Promise.all([
        renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 }),
        renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 2 }),
      ]);

      expect(results).toEqual([scope, scope]);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should answer concurrent chart denials from the single refetch', async () => {
      const { renderingPermission, serverInterface, hashServerChartsMock } = setupDenied();
      hashServerChartsMock.mockReturnValueOnce(new Set()).mockReturnValueOnce(new Set(['HASH']));

      const results = await Promise.all([
        renderingPermission.canExecuteChart({ renderingId: 42, chartRequest, userId: 1 }),
        renderingPermission.canExecuteChart({ renderingId: 42, chartRequest, userId: 2 }),
      ]);

      expect(results).toEqual([true, true]);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should refetch the scope again once the refetch interval has elapsed', async () => {
      const { renderingPermission, serverInterface } = setupDenied();

      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });
      jest.setSystemTime(FORCED_REFETCH_INTERVAL_IN_SECONDS * 1000);
      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(3);
    });

    it('should throttle the refetch of each rendering independently', async () => {
      const { renderingPermission, serverInterface, options } = setupDenied();

      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });
      await renderingPermission.getScope({ renderingId: 43, collectionName: 'books', userId: 1 });

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(4);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledWith(43, options);
    });

    it('should refetch for a segment query at most once within the refetch interval', async () => {
      const { renderingPermission, serverInterface, verifySQLQueryMock } = setupDenied();
      verifySQLQueryMock.mockReturnValue(true);

      const params = {
        renderingId: 42,
        collectionName: 'actors',
        segmentQuery: 'SELECT * from actors',
        userId: 1,
      };
      await renderingPermission.canExecuteSegmentQuery(params);
      const result = await renderingPermission.canExecuteSegmentQuery(params);

      expect(result).toBe(false);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should not let a scope denial use up the chart and users refetch', async () => {
      const { renderingPermission, serverInterface, userPermission } = setupDenied();

      await renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 });
      const result = await renderingPermission.canExecuteChart({
        renderingId: 42,
        chartRequest,
        userId: 1,
      });

      expect(result).toBe(false);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(3);
      expect(userPermission.invalidateCache).toHaveBeenCalledTimes(1);
    });

    it('should refetch once when denials of different collections happen concurrently', async () => {
      const { renderingPermission, serverInterface } = setupDenied();

      await Promise.all([
        renderingPermission.getScope({ renderingId: 42, collectionName: 'books', userId: 1 }),
        renderingPermission.getScope({ renderingId: 42, collectionName: 'authors', userId: 1 }),
      ]);

      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
    });

    it('should refetch for a chart at most once within the refetch interval', async () => {
      const { renderingPermission, serverInterface, userPermission } = setupDenied();

      await renderingPermission.canExecuteChart({ renderingId: 42, chartRequest, userId: 1 });
      const result = await renderingPermission.canExecuteChart({
        renderingId: 42,
        chartRequest,
        userId: 1,
      });

      expect(result).toBe(false);
      expect(serverInterface.getRenderingPermissions).toHaveBeenCalledTimes(2);
      expect(userPermission.invalidateCache).toHaveBeenCalledTimes(1);
    });
  });
});
