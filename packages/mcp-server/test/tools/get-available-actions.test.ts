import { buildApplicationServices } from '@forestadmin/forestadmin-client';
import { z } from 'zod';

import { MAX_RECORD_IDS } from '../../src/tools/get-available-actions';
import { clearSchemaCache } from '../../src/utils/schema-fetcher';
import {
  RISK_CONDITION,
  USER_ID,
  actionOf,
  actionsOf,
  call,
  countingAgent,
  declare,
  filtersSentBy,
  loansWith,
  permissionServiceOf,
  useSchema,
} from '../helpers/available-actions';

jest.mock('../../src/utils/agent-caller');

describe('declareGetAvailableActionsTool', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearSchemaCache();
    useSchema(loansWith());
  });

  describe('registration', () => {
    it('should register a read-only tool', () => {
      const { config } = declare(permissionServiceOf({}));

      expect(config).toEqual(
        expect.objectContaining({
          title: 'List the actions available on records',
          annotations: { readOnlyHint: true },
        }),
      );
    });

    it.each([
      ['no record id', []],
      ['more record ids than the bound', Array.from({ length: MAX_RECORD_IDS + 1 }, (_, i) => i)],
    ])('should refuse %s', (_, recordIds) => {
      const { config } = declare(permissionServiceOf({}));
      const input = z.object(config.inputSchema as z.ZodRawShape);

      expect(input.safeParse({ collectionName: 'loans', recordIds }).success).toBe(false);
    });
  });

  describe('permissions', () => {
    it('should leave out an action the role cannot trigger', async () => {
      const permissionService = permissionServiceOf({
        canTrigger: name => name !== 'Rate the risk',
      });

      const result = await call(permissionService, [12]);

      expect(actionsOf(result)).toEqual(['Upload document']);
      expect(permissionService.canTriggerCustomAction).toHaveBeenCalledWith({
        userId: USER_ID,
        collectionName: 'loans',
        customActionName: 'Rate the risk',
      });
    });

    it('should keep every action without a condition, in schema order, without calling the agent', async () => {
      const query = countingAgent(() => 1);

      const result = await call(permissionServiceOf({}), [12]);

      expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
      expect(query).not.toHaveBeenCalled();
    });

    it('should keep every action on a development environment', async () => {
      const forestAdminServer = {
        getEnvironmentPermissions: jest.fn().mockResolvedValue(true),
        getUsers: jest.fn().mockResolvedValue([{ id: USER_ID, roleId: 3 }]),
        getRenderingPermissions: jest.fn(),
        makeAuthService: jest.fn(),
      };
      const { permission } = buildApplicationServices(forestAdminServer as never, {
        envSecret: 'env-secret',
        logger: jest.fn(),
      });
      const query = countingAgent(() => 1);

      const result = await call(permission, [12]);

      expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('action types', () => {
    beforeEach(() => {
      useSchema(loansWith([actionOf('Sign', 'single'), actionOf('Close all', 'global')]));
    });

    it('should list a single-record action for exactly one record', async () => {
      const result = await call(permissionServiceOf({}), [12]);

      expect(actionsOf(result)).toEqual(['Sign', 'Close all']);
    });

    it('should leave out a single-record action for several records', async () => {
      const result = await call(permissionServiceOf({}), [12, 13]);

      expect(actionsOf(result)).toEqual(['Close all']);
    });

    it("should check a global action's condition on the whole collection, without the ids", async () => {
      const query = countingAgent(filters => (filters ? 1 : 5));

      const result = await call(permissionServiceOf({ conditionOf: () => RISK_CONDITION }), [12]);

      expect(actionsOf(result)).toEqual(['Sign']);
      expect(filtersSentBy(query)).toEqual(
        expect.arrayContaining([
          undefined,
          {
            aggregator: 'and',
            conditions: [{ field: 'status', operator: 'equal', value: 'open' }],
          },
        ]),
      );
    });
  });

  describe('errors', () => {
    it('should answer an error when the user id is missing', async () => {
      const result = await declare(permissionServiceOf({})).handler(
        { collectionName: 'loans', recordIds: [12] },
        { authInfo: { token: 't', extra: { renderingId: 1 } } },
      );

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Invalid or missing userId in authentication context' }],
        isError: true,
      });
    });

    it('should answer an error when the permissions cannot be fetched', async () => {
      const permissionService = permissionServiceOf({});
      jest
        .mocked(permissionService.canTriggerCustomAction)
        .mockRejectedValue(new Error('Forest is unreachable'));

      const result = await call(permissionService, [12]);

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Forest is unreachable' }],
        isError: true,
      });
    });

    it('should answer an error when no permission service is wired', async () => {
      const result = await call(undefined, [12]);

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Action permissions are not available on this server' }],
        isError: true,
      });
    });
  });
});
