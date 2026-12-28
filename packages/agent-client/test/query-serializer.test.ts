import QuerySerializer from '../src/query-serializer';

describe('QuerySerializer', () => {
  describe('serialize', () => {
    it('should return empty object when query is undefined', () => {
      const result = QuerySerializer.serialize(undefined, 'users');
      expect(result).toEqual({});
    });

    it('should return empty object when query is null', () => {
      const result = QuerySerializer.serialize(null as any, 'users');
      expect(result).toEqual({});
    });

    it('should serialize search query', () => {
      const result = QuerySerializer.serialize({ search: 'john' }, 'users');
      expect(result.search).toBe('john');
    });

    it('sends each field an entry names between commas, once and trimmed', () => {
      const result = QuerySerializer.serialize(
        { fields: ['id, name', 'name', 'country@@@name, capital:name'] },
        'users',
      );

      expect(result).toEqual({
        'fields[users]': 'id,name,country',
        'fields[country]': 'name,capital:name',
      });
    });

    describe('search', () => {
      it('should trim the search', () => {
        const result = QuerySerializer.serialize({ search: ' john ' }, 'users');

        expect(result.search).toBe('john');
      });

      it('should leave a blank search out', () => {
        const result = QuerySerializer.serialize({ search: '   ' }, 'users');

        expect(result).not.toHaveProperty('search');
      });

      it('should send searchExtended when the search reaches related collections', () => {
        const result = QuerySerializer.serialize(
          { search: 'john', shouldSearchInRelation: true },
          'users',
        );

        expect(result.searchExtended).toBe(true);
      });

      it('should leave searchExtended out when the search stays on the collection', () => {
        const result = QuerySerializer.serialize(
          { search: 'john', shouldSearchInRelation: false },
          'users',
        );

        expect(result).not.toHaveProperty('searchExtended');
      });

      it('should leave searchExtended out when there is no search to extend', () => {
        const result = QuerySerializer.serialize(
          { search: ' ', shouldSearchInRelation: true },
          'users',
        );

        expect(result).not.toHaveProperty('searchExtended');
      });
    });

    describe('timezone', () => {
      it('should send the time zone of the call', () => {
        const result = QuerySerializer.serialize({ timezone: 'Asia/Tokyo' }, 'users');

        expect(result.timezone).toBe('Asia/Tokyo');
      });

      it('should carry no time zone key when the call names none, so the client default applies', () => {
        const result = QuerySerializer.serialize({ search: 'john' }, 'users');

        expect(result).toStrictEqual({ search: 'john' });
      });
    });

    describe('pagination', () => {
      it('should serialize pagination with both size and number', () => {
        const result = QuerySerializer.serialize({ pagination: { size: 10, number: 2 } }, 'users');
        expect(result['page[size]']).toBe(10);
        expect(result['page[number]']).toBe(2);
      });

      it('should serialize pagination with only size', () => {
        const result = QuerySerializer.serialize({ pagination: { size: 25 } }, 'users');
        expect(result['page[size]']).toBe(25);
        expect(result['page[number]']).toBeUndefined();
      });

      it('should serialize pagination with only number', () => {
        const result = QuerySerializer.serialize({ pagination: { number: 5 } }, 'users');
        expect(result['page[size]']).toBeUndefined();
        expect(result['page[number]']).toBe(5);
      });

      it('should handle pagination with size of 0', () => {
        const result = QuerySerializer.serialize({ pagination: { size: 0, number: 1 } }, 'users');
        expect(result['page[size]']).toBe(0);
        expect(result['page[number]']).toBe(1);
      });

      it('should handle pagination with number of 0', () => {
        const result = QuerySerializer.serialize({ pagination: { size: 10, number: 0 } }, 'users');
        expect(result['page[size]']).toBe(10);
        expect(result['page[number]']).toBe(0);
      });

      it('should handle large pagination values', () => {
        const result = QuerySerializer.serialize(
          { pagination: { size: 1000000, number: 999999 } },
          'users',
        );
        expect(result['page[size]']).toBe(1000000);
        expect(result['page[number]']).toBe(999999);
      });

      it('should handle empty pagination object', () => {
        const result = QuerySerializer.serialize({ pagination: {} }, 'users');
        expect(result['page[size]']).toBeUndefined();
        expect(result['page[number]']).toBeUndefined();
      });

      it('should handle undefined pagination', () => {
        const result = QuerySerializer.serialize({ pagination: undefined }, 'users');
        expect(result['page[size]']).toBeUndefined();
        expect(result['page[number]']).toBeUndefined();
      });

      it('should serialize pagination combined with other options', () => {
        const result = QuerySerializer.serialize(
          {
            search: 'john',
            pagination: { size: 15, number: 3 },
            fields: ['id', 'name'],
          },
          'users',
        );
        expect(result.search).toBe('john');
        expect(result['page[size]']).toBe(15);
        expect(result['page[number]']).toBe(3);
        expect(result['fields[users]']).toBe('id,name');
      });
    });

    it('should serialize fields with escaped collection name', () => {
      const result = QuerySerializer.serialize({ fields: ['id', 'name', 'email'] }, 'users');
      expect(result['fields[users]']).toBe('id,name,email');
    });

    it('should serialize fields as a single comma-separated value, not an array', () => {
      // Regression: an array serializes as repeated params that Ruby agents collapse to one.
      const result = QuerySerializer.serialize(
        { fields: ['first_name', 'last_name', 'email'] },
        'users',
      );
      expect(result['fields[users]']).toBe('first_name,last_name,email');
      expect(Array.isArray(result['fields[users]'])).toBe(false);
    });

    it('should serialize ascending sort', () => {
      const result = QuerySerializer.serialize(
        { sort: { field: 'name', ascending: true } },
        'users',
      );
      expect(result.sort).toBe('name');
    });

    it('should serialize descending sort', () => {
      const result = QuerySerializer.serialize(
        { sort: { field: 'name', ascending: false } },
        'users',
      );
      expect(result.sort).toBe('-name');
    });

    it('should join an array of sort clauses in order', () => {
      const result = QuerySerializer.serialize(
        {
          sort: [
            { field: 'created_at', ascending: false },
            { field: 'owner.name', ascending: true },
            { field: 'id', ascending: true },
          ],
        },
        'users',
      );
      expect(result.sort).toBe('-created_at,owner.name,id');
    });

    it('should serialize a single-clause array like a single clause', () => {
      const result = QuerySerializer.serialize(
        { sort: [{ field: 'name', ascending: false }] },
        'users',
      );
      expect(result.sort).toBe('-name');
    });

    it('should leave sort undefined for an empty array', () => {
      const result = QuerySerializer.serialize({ sort: [] }, 'users');
      expect(result.sort).toBeUndefined();
    });

    it('should serialize filters with conditionTree and convert operators to snake_case', () => {
      const filters = {
        field: 'status',
        operator: 'Equal' as const,
        value: 'active',
      };
      const result = QuerySerializer.serialize({ filters }, 'users');
      expect(result.filters).toBe(
        JSON.stringify({ field: 'status', operator: 'equal', value: 'active' }),
      );
    });

    it('should convert PascalCase operators to snake_case in nested conditions', () => {
      const filters = {
        aggregator: 'And' as const,
        conditions: [
          { field: 'status', operator: 'Equal' as const, value: 'active' },
          { field: 'age', operator: 'GreaterThan' as const, value: 18 },
        ],
      };
      const result = QuerySerializer.serialize({ filters }, 'users');
      const parsed = JSON.parse(result.filters as string);
      expect(parsed.aggregator).toBe('and');
      expect(parsed.conditions[0].operator).toBe('equal');
      expect(parsed.conditions[1].operator).toBe('greater_than');
    });

    it('should convert multi-word PascalCase operators to snake_case', () => {
      const filters = {
        aggregator: 'Or' as const,
        conditions: [
          { field: 'date', operator: 'PreviousXDaysToDate' as const, value: 7 },
          { field: 'name', operator: 'NotContains' as const, value: 'test' },
          { field: 'time', operator: 'BeforeXHoursAgo' as const, value: 24 },
        ],
      };
      const result = QuerySerializer.serialize({ filters }, 'users');
      const parsed = JSON.parse(result.filters as string);
      expect(parsed.aggregator).toBe('or');
      expect(parsed.conditions[0].operator).toBe('previous_x_days_to_date');
      expect(parsed.conditions[1].operator).toBe('not_contains');
      expect(parsed.conditions[2].operator).toBe('before_x_hours_ago');
    });

    it('should convert I-prefixed operators to snake_case', () => {
      const filters = {
        aggregator: 'And' as const,
        conditions: [
          { field: 'name', operator: 'IContains' as const, value: 'foo' },
          { field: 'name', operator: 'ILike' as const, value: '%bar%' },
          { field: 'name', operator: 'NotIContains' as const, value: 'baz' },
        ],
      };
      const result = QuerySerializer.serialize({ filters }, 'users');
      const parsed = JSON.parse(result.filters as string);
      expect(parsed.conditions[0].operator).toBe('i_contains');
      expect(parsed.conditions[1].operator).toBe('i_like');
      expect(parsed.conditions[2].operator).toBe('not_i_contains');
    });

    it('should serialize complex query with multiple options', () => {
      const filters = {
        aggregator: 'And' as const,
        conditions: [
          { field: 'status', operator: 'Equal' as const, value: 'active' },
          { field: 'age', operator: 'GreaterThan' as const, value: 18 },
        ],
      };
      const result = QuerySerializer.serialize(
        {
          search: 'john',
          pagination: { size: 20, number: 1 },
          fields: ['id', 'name'],
          sort: { field: 'createdAt', ascending: false },
          filters,
        },
        'users',
      );

      expect(result.search).toBe('john');
      expect(result['page[size]']).toBe(20);
      expect(result['page[number]']).toBe(1);
      expect(result['fields[users]']).toBe('id,name');
      expect(result.sort).toBe('-createdAt');
      const parsed = JSON.parse(result.filters as string);
      expect(parsed.conditions[0].operator).toBe('equal');
      expect(parsed.conditions[1].operator).toBe('greater_than');
    });

    it.each(['user+data', 'user data', 'utilisé', 'what?', 'a*b'])(
      'keys the projection on the raw collection name %s, the key the agent reads',
      collectionName => {
        const result = QuerySerializer.serialize({ fields: ['id'] }, collectionName);
        expect(result).toEqual({ [`fields[${collectionName}]`]: 'id' });
      },
    );

    it('should handle undefined sort', () => {
      const result = QuerySerializer.serialize({ sort: undefined }, 'users');
      expect(result.sort).toBeUndefined();
    });

    it('should handle undefined filters', () => {
      const result = QuerySerializer.serialize({ filters: undefined }, 'users');
      expect(result.filters).toBeUndefined();
    });

    describe('fields with @@@ separator for relations', () => {
      it('should handle single relation field with @@@ separator', () => {
        const result = QuerySerializer.serialize({ fields: ['id', 'customer@@@name'] }, 'orders');

        expect(result['fields[orders]']).toBe('id,customer');
        expect(result['fields[customer]']).toBe('name');
      });

      it('should handle multiple relation fields from the same relation', () => {
        const result = QuerySerializer.serialize(
          { fields: ['id', 'customer@@@name', 'customer@@@email'] },
          'orders',
        );

        expect(result['fields[orders]']).toBe('id,customer');
        expect(result['fields[customer]']).toBe('name,email');
      });

      it('should handle multiple different relations', () => {
        const result = QuerySerializer.serialize(
          { fields: ['id', 'customer@@@name', 'product@@@title'] },
          'orders',
        );

        expect(result['fields[orders]']).toBe('id,customer,product');
        expect(result['fields[customer]']).toBe('name');
        expect(result['fields[product]']).toBe('title');
      });

      it('should only process first level of relation with multiple @@@ separators', () => {
        const result = QuerySerializer.serialize(
          { fields: ['id', 'customer@@@address@@@city'] },
          'orders',
        );

        // "address@@@city" stays the field name — no nesting beyond the first level
        expect(result['fields[orders]']).toBe('id,customer');
        expect(result['fields[customer]']).toBe('address@@@city');
        expect(result['fields[address]']).toBeUndefined();
      });

      it('should handle only relation fields without simple fields', () => {
        const result = QuerySerializer.serialize(
          { fields: ['customer@@@name', 'customer@@@email'] },
          'orders',
        );

        expect(result['fields[orders]']).toBe('customer');
        expect(result['fields[customer]']).toBe('name,email');
      });

      it('keys a related projection on the raw relation name', () => {
        const result = QuerySerializer.serialize({ fields: ['id', 'user data@@@name'] }, 'orders');

        expect(result).toEqual({ 'fields[orders]': 'id,user data', 'fields[user data]': 'name' });
      });

      it('should handle empty fields array', () => {
        const result = QuerySerializer.serialize({ fields: [] }, 'orders');

        // Empty array should not produce any fields key (no [""])
        expect(result['fields[orders]']).toBeUndefined();
      });

      it('should skip empty strings in fields', () => {
        const result = QuerySerializer.serialize({ fields: ['', 'name', ''] }, 'users');

        expect(result['fields[users]']).toBe('name');
      });

      it('should skip malformed @@@ separator with missing relation name', () => {
        const result = QuerySerializer.serialize({ fields: ['id', '@@@fieldName'] }, 'orders');

        // Should only include 'id', skip the malformed '@@@fieldName'
        expect(result['fields[orders]']).toBe('id');
      });

      it('should skip malformed @@@ separator with missing field name', () => {
        const result = QuerySerializer.serialize({ fields: ['id', 'customer@@@'] }, 'orders');

        // Should only include 'id', skip the malformed 'customer@@@'
        expect(result['fields[orders]']).toBe('id');
      });

      it('should skip standalone @@@ separator', () => {
        const result = QuerySerializer.serialize({ fields: ['id', '@@@'] }, 'orders');

        // Should only include 'id', skip the malformed '@@@'
        expect(result['fields[orders]']).toBe('id');
      });

      it('should not include duplicate relation names', () => {
        const result = QuerySerializer.serialize(
          { fields: ['id', 'customer@@@name', 'customer@@@email'] },
          'orders',
        );

        // customer appears once even though two of its fields were requested
        expect(result['fields[orders]']).toBe('id,customer');
      });

      it('should not include duplicate field names', () => {
        const result = QuerySerializer.serialize({ fields: ['id', 'id', 'name', 'name'] }, 'users');

        expect(result['fields[users]']).toBe('id,name');
      });

      it('should handle whitespace in field names', () => {
        const result = QuerySerializer.serialize({ fields: ['  id  ', '  name  '] }, 'users');

        expect(result['fields[users]']).toBe('id,name');
      });

      it('should handle whitespace around @@@ separator', () => {
        const result = QuerySerializer.serialize({ fields: ['  customer  @@@  name  '] }, 'orders');

        expect(result['fields[orders]']).toBe('customer');
        expect(result['fields[customer]']).toBe('name');
      });
    });
  });
});
