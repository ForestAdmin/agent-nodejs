import type { Logger } from '../../src/server';
import type { ForestSchema } from '../../src/utils/schema-fetcher';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';

import declareListTool from '../../src/tools/list';
import buildClient from '../../src/utils/agent-caller';
import { fetchForestSchema } from '../../src/utils/schema-fetcher';
import createMockForestServerClient from '../helpers/forest-server-client';

jest.mock('../../src/utils/agent-caller');
jest.mock('../../src/utils/schema-fetcher');

type Handler = (
  options: unknown,
  extra: unknown,
) => Promise<{ content: { text: string }[]; isError?: boolean }>;

const field = (name: string, reference: string | null = null) => ({
  field: name,
  type: reference ? 'Number' : 'String',
  isSortable: true,
  enums: null,
  reference,
  isReadOnly: false,
  isRequired: false,
  isPrimaryKey: name === 'id',
  ...(reference && { relationship: 'BelongsTo' as const }),
});

const schema = {
  collections: [
    { name: 'users', fields: [field('id'), field('name'), field('team', 'teams.id')] },
    { name: 'teams', fields: [field('id'), field('title')] },
  ],
} as unknown as ForestSchema;

const extra = { authInfo: { token: 't', extra: { forestServerToken: 'f', renderingId: '1' } } };

const logger: jest.MockedFunction<Logger> = jest.fn();
const list = jest.fn();
const listAndCount = jest.fn();
const capabilities = jest.fn();

function declare(): Handler {
  let handler: Handler;
  const mcpServer = {
    registerTool: jest.fn((name, config, registered) => {
      handler = registered;
    }),
  } as unknown as McpServer;

  declareListTool(mcpServer, {
    forestServerClient: createMockForestServerClient(),
    logger,
    collectionNames: [],
  });

  return handler;
}

function listUsers(fields: string[], enableCount?: boolean) {
  return declare()({ collectionName: 'users', fields, enableCount }, extra);
}

function textOf(result: { content: { text: string }[] }): string {
  return result.content.map(block => block.text).join('\n');
}

describe('list with guessed fields', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(fetchForestSchema).mockResolvedValue(schema);
    list.mockResolvedValue([]);
    listAndCount.mockResolvedValue({ records: [], totalCount: 0 });
    capabilities.mockResolvedValue({ fields: [{ name: 'id' }, { name: 'team_id' }] });
    jest.mocked(buildClient).mockReturnValue({
      rpcClient: { collection: jest.fn().mockReturnValue({ list, listAndCount, capabilities }) },
      authData: undefined,
    } as unknown as ReturnType<typeof buildClient>);
  });

  it('should list with the known fields only', async () => {
    await listUsers(['name', 'nickname', 'team@@@title', 'team@@@color', 'ghost@@@x']);

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ fields: ['name', 'team@@@title'] }),
    );
  });

  it('should name the ignored fields and point to describeCollection', async () => {
    const result = await listUsers(['name', 'nickname', 'team@@@color']);

    expect(textOf(result)).toContain(
      'Ignored fields that are not in the schema: nickname, team@@@color. ' +
        'Call describeCollection on users',
    );
  });

  it('should add no note when every field is known', async () => {
    const result = await listUsers(['name', 'team@@@title']);

    expect(textOf(result)).not.toContain('Ignored fields');
  });

  it('should keep a foreign key the agent lists beyond the schema', async () => {
    await listUsers(['name', 'team_id']);

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ fields: ['name', 'team_id'] }));
  });

  it('should count with the known fields only', async () => {
    await listUsers(['name', 'nickname'], true);

    expect(listAndCount).toHaveBeenCalledWith(expect.objectContaining({ fields: ['name'] }));
  });

  it('should answer an error naming the fields when none is known', async () => {
    const result = await listUsers(['nickname', 'team@@@color']);

    expect(result).toEqual({
      content: [
        {
          type: 'text',
          text: expect.stringContaining(
            'None of the requested fields is in the schema: nickname, team@@@color.',
          ),
        },
      ],
      isError: true,
    });
    expect(list).not.toHaveBeenCalled();
  });

  describe("when the agent's field list cannot be read", () => {
    beforeEach(() => {
      capabilities.mockRejectedValue(new Error('Agent down'));
    });

    it('should keep every requested field', async () => {
      await listUsers(['name', 'team_id']);

      expect(list).toHaveBeenCalledWith(expect.objectContaining({ fields: ['name', 'team_id'] }));
    });

    it('should log a warning', async () => {
      await listUsers(['name', 'team_id']);

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Keeping every requested field of "users": ' +
          "the agent's field list could not be read: Agent down",
      );
    });
  });

  describe('when the schema cannot be fetched', () => {
    beforeEach(() => {
      jest.mocked(fetchForestSchema).mockRejectedValue(new Error('Forest is unreachable'));
    });

    it('should keep every requested field', async () => {
      await listUsers(['name', 'nickname']);

      expect(list).toHaveBeenCalledWith(expect.objectContaining({ fields: ['name', 'nickname'] }));
    });

    it('should log a warning', async () => {
      await listUsers(['name', 'nickname']);

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Keeping every requested field of "users": ' +
          'the schema could not be fetched: Forest is unreachable',
      );
    });
  });
});
