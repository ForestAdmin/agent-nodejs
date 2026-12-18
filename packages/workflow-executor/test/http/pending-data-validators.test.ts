import patchBodySchemas from '../../src/http/pending-data-validators';

describe('patchBodySchemas', () => {
  describe('guidance', () => {
    const schema = patchBodySchemas.guidance;
    if (!schema) throw new Error('guidance schema not registered');

    it('accepts { userInput: "text" }', () => {
      expect(schema.parse({ userInput: 'some text' })).toEqual({ userInput: 'some text' });
    });

    it('accepts {} (userInput absent — user submitted without input)', () => {
      expect(schema.parse({})).toEqual({});
    });

    it('accepts { userInput: "" } (empty string)', () => {
      expect(schema.parse({ userInput: '' })).toEqual({ userInput: '' });
    });

    it('rejects unknown fields (strict schema)', () => {
      expect(() => schema.parse({ userInput: 'text', extra: 'leak' })).toThrow();
    });

    it('accepts { selectedOptions } with option ids', () => {
      expect(schema.parse({ selectedOptions: ['opt-1', 'opt-2'] })).toEqual({
        selectedOptions: ['opt-1', 'opt-2'],
      });
    });

    it('rejects an empty selectedOptions', () => {
      expect(schema.safeParse({ selectedOptions: [] }).success).toBe(false);
    });

    it('rejects an option selected twice', () => {
      const result = schema.safeParse({ selectedOptions: ['opt-1', 'opt-1'] });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe('each option can be selected once');
    });

    it('rejects an empty option id', () => {
      expect(schema.safeParse({ selectedOptions: [''] }).success).toBe(false);
    });

    it('rejects userInput and selectedOptions sent together', () => {
      const result = schema.safeParse({ userInput: 'text', selectedOptions: ['opt-1'] });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe(
        'Send either "userInput" or "selectedOptions", not both',
      );
    });
  });

  describe('update-record', () => {
    const schema = patchBodySchemas['update-record'];
    if (!schema) throw new Error('update-record schema not registered');

    it('accepts { userConfirmed: true } without value (AI-proposed value kept)', () => {
      expect(schema.parse({ userConfirmed: true })).toEqual({ userConfirmed: true });
    });

    it('accepts string value override', () => {
      expect(schema.parse({ userConfirmed: true, value: 'new' })).toEqual({
        userConfirmed: true,
        value: 'new',
      });
    });

    it('accepts number value override', () => {
      expect(schema.parse({ userConfirmed: true, value: 42 })).toEqual({
        userConfirmed: true,
        value: 42,
      });
    });

    it('accepts empty string value', () => {
      expect(schema.parse({ userConfirmed: true, value: '' })).toEqual({
        userConfirmed: true,
        value: '',
      });
    });

    it('accepts zero value', () => {
      expect(schema.parse({ userConfirmed: true, value: 0 })).toEqual({
        userConfirmed: true,
        value: 0,
      });
    });

    // value is now z.unknown(): the HTTP schema no longer judges the business type.
    // The update-record executor coerces/validates it field-aware (buildZodSchemaForField).
    it('accepts boolean value (coerced field-aware downstream)', () => {
      expect(schema.parse({ userConfirmed: true, value: true })).toEqual({
        userConfirmed: true,
        value: true,
      });
    });

    it('accepts array value (coerced field-aware downstream)', () => {
      expect(schema.parse({ userConfirmed: true, value: [1, 2] })).toEqual({
        userConfirmed: true,
        value: [1, 2],
      });
    });

    it('accepts null value', () => {
      expect(schema.parse({ userConfirmed: true, value: null })).toEqual({
        userConfirmed: true,
        value: null,
      });
    });

    it('accepts object value (coerced field-aware downstream)', () => {
      expect(schema.parse({ userConfirmed: true, value: { foo: 'bar' } })).toEqual({
        userConfirmed: true,
        value: { foo: 'bar' },
      });
    });

    it('rejects missing userConfirmed', () => {
      expect(() => schema.parse({ value: 'x' })).toThrow();
    });

    it('rejects unknown fields (strict schema)', () => {
      expect(() => schema.parse({ userConfirmed: true, value: 'x', extra: 'leak' })).toThrow();
    });

    it('accepts a values map keyed by field name (multi-field confirmation)', () => {
      expect(
        schema.parse({ userConfirmed: true, values: { status: 'active', age: '42', note: null } }),
      ).toEqual({ userConfirmed: true, values: { status: 'active', age: '42', note: null } });
    });

    it('accepts an empty values map', () => {
      expect(schema.parse({ userConfirmed: true, values: {} })).toEqual({
        userConfirmed: true,
        values: {},
      });
    });

    it('rejects values that is not an object', () => {
      const parsed = schema.safeParse({ userConfirmed: true, values: ['active'] });

      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map(issue => issue.path)).toEqual([['values']]);
    });

    it('rejects value and values together', () => {
      const parsed = schema.safeParse({
        userConfirmed: true,
        value: 'x',
        values: { status: 'active' },
      });

      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map(issue => issue.message)).toEqual([
        'Send either "value" or "values", not both',
      ]);
    });

    it('accepts value and values together on a rejection, which skips the step', () => {
      expect(
        schema.parse({ userConfirmed: false, value: 'x', values: { status: 'active' } }),
      ).toEqual({ userConfirmed: false, value: 'x', values: { status: 'active' } });
    });
  });

  describe('trigger-action', () => {
    const schema = patchBodySchemas['trigger-action'];
    if (!schema) throw new Error('trigger-action schema not registered');

    it('accepts { userConfirmed: true, actionResult: <opaque> }', () => {
      const parsed = schema.parse({
        userConfirmed: true,
        actionResult: { success: 'ok', html: '<p>done</p>' },
      });

      expect(parsed).toEqual({
        userConfirmed: true,
        actionResult: { success: 'ok', html: '<p>done</p>' },
      });
    });

    it('accepts { userConfirmed: true, actionResult: null } (void action)', () => {
      const parsed = schema.parse({ userConfirmed: true, actionResult: null });

      expect(parsed).toEqual({ userConfirmed: true, actionResult: null });
    });

    it('accepts { userConfirmed: false } without actionResult (skip flow)', () => {
      const parsed = schema.parse({ userConfirmed: false });

      expect(parsed).toEqual({ userConfirmed: false });
    });

    it('accepts a declined form carrying the branch the user picked', () => {
      const parsed = schema.parse({ userConfirmed: false, selectedOption: 'rejected' });

      expect(parsed).toEqual({ userConfirmed: false, selectedOption: 'rejected' });
    });

    it('rejects a branch that is not an approval outcome', () => {
      expect(() => schema.parse({ userConfirmed: false, selectedOption: 'maybe' })).toThrow();
    });

    it('accepts a confirmation naming the records a Bulk action ran on', () => {
      const parsed = schema.parse({ userConfirmed: true, actionResult: {}, recordIds: ['1', '2'] });

      expect(parsed).toEqual({ userConfirmed: true, actionResult: {}, recordIds: ['1', '2'] });
    });

    it('rejects a confirmation naming an empty list of records', () => {
      expect(() =>
        schema.parse({ userConfirmed: true, actionResult: {}, recordIds: [] }),
      ).toThrow();
    });

    it('accepts a pending-approval submit carrying the approval request id', () => {
      const parsed = schema.parse({
        userConfirmed: true,
        submissionOutcome: 'pending-approval',
        approvalRequest: { id: 'appr-1' },
      });

      expect(parsed).toEqual({
        userConfirmed: true,
        submissionOutcome: 'pending-approval',
        approvalRequest: { id: 'appr-1' },
      });
    });

    it('rejects an approvalRequest with an empty id', () => {
      expect(() => schema.parse({ userConfirmed: true, approvalRequest: { id: '' } })).toThrow();
    });

    it('rejects extra keys inside approvalRequest (strict)', () => {
      expect(() =>
        schema.parse({ userConfirmed: true, approvalRequest: { id: 'a', extra: 'leak' } }),
      ).toThrow();
    });

    it('rejects unknown fields (strict schema)', () => {
      expect(() =>
        schema.parse({ userConfirmed: true, actionResult: {}, extra: 'leak' }),
      ).toThrow();
    });

    it('rejects missing userConfirmed', () => {
      expect(() => schema.parse({ actionResult: {} })).toThrow();
    });

    it('rejects non-boolean userConfirmed', () => {
      expect(() => schema.parse({ userConfirmed: 'yes' })).toThrow();
    });
  });

  describe('load-related-record', () => {
    const schema = patchBodySchemas['load-related-record'];
    if (!schema) throw new Error('load-related-record schema not registered');

    it('accepts confirmation with no overrides', () => {
      expect(schema.parse({ userConfirmed: true })).toEqual({ userConfirmed: true });
    });

    it('deserializes selectedRecordId from pipe string to array', () => {
      const result = schema.parse({ userConfirmed: true, selectedRecordId: 'pk1|pk2' }) as {
        selectedRecordId: unknown;
      };

      expect(result.selectedRecordId).toEqual(['pk1', 'pk2']);
    });

    describe('selectedRecordIds, on a Multiple step', () => {
      it('deserializes each picked record from its pipe string', () => {
        expect(
          schema.parse({ userConfirmed: true, selectedRecordIds: ['pk1|pk2', '42'] }),
        ).toStrictEqual({ userConfirmed: true, selectedRecordIds: [['pk1', 'pk2'], ['42']] });
      });

      it.each([
        ['an empty list', []],
        ['more than 50 records', Array.from({ length: 51 }, (_, i) => String(i))],
        ['an empty id', ['']],
        ['an id with an empty segment', ['pk1|']],
      ])('refuses %s', (_label, selectedRecordIds) => {
        expect(() => schema.parse({ userConfirmed: true, selectedRecordIds })).toThrow();
      });

      it('refuses a relation override confirmed with selectedRecordIds alone', () => {
        expect(() =>
          schema.parse({ userConfirmed: true, fieldName: 'ubos', selectedRecordIds: ['1'] }),
        ).toThrow();
      });

      it('refuses the same record picked twice', () => {
        expect(() =>
          schema.parse({ userConfirmed: true, selectedRecordIds: ['pk1|pk2', '42', 'pk1|pk2'] }),
        ).toThrow();
      });
    });

    it('deserializes single selectedRecordId', () => {
      const result = schema.parse({ userConfirmed: true, selectedRecordId: '42' }) as {
        selectedRecordId: unknown;
      };

      expect(result.selectedRecordId).toEqual(['42']);
    });

    it('accepts confirmation with both fieldName and selectedRecordId (relation override)', () => {
      const result = schema.parse({
        userConfirmed: true,
        fieldName: 'address',
        selectedRecordId: '7',
      }) as { selectedRecordId: unknown };

      expect(result).toMatchObject({ userConfirmed: true, fieldName: 'address' });
      expect(result.selectedRecordId).toEqual(['7']);
    });

    it('rejects fieldName override on confirm without selectedRecordId — original record ID belongs to a different collection', () => {
      expect(() => schema.parse({ userConfirmed: true, fieldName: 'address' })).toThrow(
        'selectedRecordId is required when confirming with a relation override',
      );
    });

    it('rejects empty string fieldName — empty string is not a valid field name', () => {
      expect(() => schema.parse({ userConfirmed: true, fieldName: '' })).toThrow();
    });

    it('rejects empty selectedRecordId string', () => {
      expect(() => schema.parse({ userConfirmed: true, selectedRecordId: '' })).toThrow();
    });

    it('rejects unknown fields (strict schema)', () => {
      expect(() => schema.parse({ userConfirmed: true, extra: 'leak' })).toThrow();
    });

    // Preview patch: fieldName alone, no userConfirmed. The executor uses this to
    // re-list candidates for a different relation without finalizing the step.
    it('accepts a preview patch — fieldName alone, no userConfirmed', () => {
      expect(schema.parse({ fieldName: 'address' })).toEqual({
        fieldName: 'address',
      });
    });

    it('rejects an empty patch — must carry either userConfirmed or a fieldName preview', () => {
      expect(() => schema.parse({})).toThrow();
    });
  });
});
