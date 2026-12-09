import agentSchemaOf from '../../src/schema/agent-schema';

describe('agentSchemaOf', () => {
  it('should read the same schema once for the same collections', () => {
    const collections = [{ name: 'users', actions: [] }];

    expect(agentSchemaOf(collections)).toBe(agentSchemaOf(collections));
    expect(agentSchemaOf(collections)).not.toBe(agentSchemaOf([...collections]));
  });

  it('should keep only the actions an agent can run', () => {
    const schema = agentSchemaOf([
      {
        name: 'users',
        actions: [
          { id: 'users-ban', name: 'Ban', endpoint: '/forest/_actions/users/0/ban' },
          { id: 'users-draft', name: 'Draft', endpoint: '' },
        ],
      },
    ]);

    expect(Object.keys(schema.collection('users').actions)).toEqual(['Ban']);
  });

  it('should give a collection its primary keys in the order of its fields', () => {
    const schema = agentSchemaOf([
      {
        name: 'orders',
        fields: [
          { field: 'tenantId', isPrimaryKey: true },
          { field: 'label', reference: null },
          { field: 'orderId', isPrimaryKey: true },
        ],
        actions: [],
      },
    ]);

    expect(schema.collection('orders').primaryKeys).toEqual(['tenantId', 'orderId']);
  });

  it.each([
    ['a collection the schema does not hold', 'unknown'],
    ['a collection whose fields carry no key', 'users'],
  ])('should give no primary key to %s', (_label, name) => {
    const schema = agentSchemaOf([{ name: 'users', fields: [{ field: 'id' }], actions: [] }]);

    expect(schema.collection(name).primaryKeys).toEqual([]);
  });
});
