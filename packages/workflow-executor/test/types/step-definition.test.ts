import {
  ConditionStepDefinitionSchema,
  GuidanceStepDefinitionSchema,
  LoadRelatedRecordStepDefinitionSchema,
  ReadRecordStepDefinitionSchema,
  StepExecutionMode,
  StepType,
  TriggerActionStepDefinitionSchema,
  UpdateRecordStepDefinitionSchema,
  isChoiceGuidanceStep,
} from '../../src/types/validated/step-definition';

describe('ConditionStepDefinitionSchema executionType', () => {
  const base = { type: StepType.Condition as const, options: ['Yes', 'No'] };

  it('parses each valid execution mode to its own value', () => {
    expect(
      ConditionStepDefinitionSchema.parse({ ...base, executionType: 'manual' }).executionType,
    ).toBe(StepExecutionMode.Manual);
    expect(
      ConditionStepDefinitionSchema.parse({ ...base, executionType: 'fully-automated' })
        .executionType,
    ).toBe(StepExecutionMode.FullyAutomated);
  });

  it('defaults a missing executionType to FullyAutomated', () => {
    expect(ConditionStepDefinitionSchema.parse(base).executionType).toBe(
      StepExecutionMode.FullyAutomated,
    );
  });

  // 'deterministic' is now an unknown mode — and unknown modes must be rejected, not coerced.
  it.each(['not-a-mode', 'deterministic'])(
    'rejects the unknown executionType "%s" instead of coercing it',
    executionType => {
      expect(ConditionStepDefinitionSchema.safeParse({ ...base, executionType }).success).toBe(
        false,
      );
    },
  );

  it('rejects the removed "deterministic" mode even when preRecordedArgs are present', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'deterministic',
      preRecordedArgs: {
        optionConditions: [
          {
            option: 'Yes',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-data-1', fieldName: 'amount', operator: 'present' }],
          },
        ],
        fallbackOption: 'No',
      },
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(!result.success && result.error.issues)).toContain('executionType');
  });
});

function withGetDataSource<T extends { optionConditions: Array<{ conditions: object[] }> }>(
  args: T,
): T {
  return {
    ...args,
    optionConditions: args.optionConditions.map(optionCondition => ({
      ...optionCondition,
      conditions: optionCondition.conditions.map(condition => ({
        ...condition,
        sourceType: 'get-data',
      })),
    })),
  };
}

describe('ConditionStepDefinitionSchema deterministic conditions', () => {
  const base = { type: StepType.Condition as const, options: ['High value', 'Fallback'] };
  const preRecordedArgs = {
    optionConditions: [
      {
        option: 'High value',
        aggregator: 'and',
        conditions: [
          { sourceStepId: 'get-data-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
        ],
      },
    ],
    fallbackOption: 'Fallback',
  };

  it('accepts manual with preRecordedArgs and round-trips them', () => {
    const parsed = ConditionStepDefinitionSchema.parse({
      ...base,
      executionType: 'manual',
      preRecordedArgs,
    });

    expect(parsed.executionType).toBe(StepExecutionMode.Manual);
    expect(parsed.preRecordedArgs).toEqual(withGetDataSource(preRecordedArgs));
  });

  it('accepts preRecordedArgs with no executionType at all', () => {
    const parsed = ConditionStepDefinitionSchema.parse({ ...base, preRecordedArgs });

    expect(parsed.executionType).toBe(StepExecutionMode.FullyAutomated);
    expect(parsed.preRecordedArgs).toEqual(withGetDataSource(preRecordedArgs));
  });

  // value supplied so the failure is the operator enum, not the value-less-operator refinement.
  // The last two were in the contract before PRD-1147 and are refused since, having no Filters
  // operator for the builder to render.
  it.each(['ilike', 'greater_than_or_equal', 'less_than_or_equal'])(
    'rejects the unknown operator "%s" at the schema boundary',
    operator => {
      const result = ConditionStepDefinitionSchema.safeParse({
        ...base,
        executionType: 'manual',
        preRecordedArgs: {
          ...preRecordedArgs,
          optionConditions: [
            {
              option: 'High value',
              aggregator: 'and',
              conditions: [{ sourceStepId: 'get-data-1', fieldName: 'amount', operator, value: 1 }],
            },
          ],
        },
      });

      expect(result.success).toBe(false);
      expect(JSON.stringify(!result.success && result.error.issues)).toContain('operator');
    },
  );

  // An empty reference resolves to "not found" → met: null → not met → the step routes to the
  // fallback. Same silent-fallback failure the value-less-operator refinement exists to prevent.
  it.each([
    ['sourceStepId', { sourceStepId: '', fieldName: 'amount' }],
    ['fieldName', { sourceStepId: 'get-data-1', fieldName: '' }],
  ])('rejects a condition with an empty %s', (_label, reference) => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [
          {
            option: 'High value',
            aggregator: 'and',
            conditions: [{ ...reference, operator: 'equal', value: 1 }],
          },
        ],
      },
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(!result.success && result.error.issues)).toContain(_label);
  });

  it.each([
    ['option', { option: '', fallbackOption: 'Otherwise' }],
    ['fallbackOption', { option: 'High value', fallbackOption: '' }],
  ])(
    'rejects an empty %s, which no outgoing flow can answer',
    (_label, { option, fallbackOption }) => {
      const result = ConditionStepDefinitionSchema.safeParse({
        ...base,
        preRecordedArgs: {
          fallbackOption,
          optionConditions: [
            {
              option,
              aggregator: 'and',
              conditions: [
                { sourceStepId: 'get-data-1', fieldName: 'amount', operator: 'equal', value: 1 },
              ],
            },
          ],
        },
      });

      expect(result.success).toBe(false);
      expect(JSON.stringify(!result.success && result.error.issues)).toContain(_label);
    },
  );

  it.each([undefined, null])('reads a %s sourceType as get-data', sourceType => {
    const parsed = ConditionStepDefinitionSchema.parse({
      ...base,
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [
          {
            option: 'High value',
            aggregator: 'and',
            conditions: [
              { sourceType, sourceStepId: 'get-data-1', fieldName: 'amount', operator: 'present' },
            ],
          },
        ],
      },
    });

    expect(parsed.preRecordedArgs?.optionConditions[0].conditions[0]).toMatchObject({
      sourceType: 'get-data',
    });
  });

  it('accepts a condition whose sourceType is get-data and keeps it', () => {
    const condition = {
      sourceType: 'get-data',
      sourceStepId: 'get-data-1',
      fieldName: 'amount',
      operator: 'equal',
      value: 1,
    };

    const parsed = ConditionStepDefinitionSchema.parse({
      ...base,
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [{ option: 'High value', aggregator: 'and', conditions: [condition] }],
      },
    });

    expect(parsed.preRecordedArgs?.optionConditions[0].conditions[0]).toEqual(condition);
  });

  it('rejects a condition whose sourceType this executor does not know', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [
          {
            option: 'High value',
            aggregator: 'and',
            conditions: [
              {
                sourceType: 'unknown-source',
                sourceStepId: 'get-data-1',
                fieldName: 'amount',
                operator: 'equal',
                value: 1,
              },
            ],
          },
        ],
      },
    });

    expect(result.success).toBe(false);
    expect(!result.success && result.error.issues).toEqual([
      expect.objectContaining({
        path: ['preRecordedArgs', 'optionConditions', 0, 'conditions', 0, 'sourceType'],
        message: expect.stringContaining('"get-data"'),
      }),
    ]);
  });

  describe('a Decision source', () => {
    function parseSelectedOptionCondition(condition: Record<string, unknown>) {
      return ConditionStepDefinitionSchema.safeParse({
        ...base,
        preRecordedArgs: {
          ...preRecordedArgs,
          optionConditions: [
            {
              option: 'High value',
              aggregator: 'and',
              conditions: [
                {
                  sourceType: 'decision',
                  sourceStepId: 'decision-1',
                  fieldName: 'selectedOption',
                  ...condition,
                },
              ],
            },
          ],
        },
      });
    }

    it.each([
      ['equal', 'Approved'],
      ['not_equal', 'Approved'],
      ['in', ['Approved', 'Rejected']],
      ['not_in', ['Approved']],
    ])('accepts %s with %j', (operator, value) => {
      const result = parseSelectedOptionCondition({ operator, value });

      expect(
        result.success && result.data.preRecordedArgs?.optionConditions[0].conditions[0],
      ).toEqual({
        sourceType: 'decision',
        sourceStepId: 'decision-1',
        fieldName: 'selectedOption',
        operator,
        value,
      });
    });

    it.each([
      [
        'another field',
        { fieldName: 'end', operator: 'equal', value: 'Approved' },
        'a decision source only exposes the "selectedOption" field',
      ],
      [
        'a quantifier',
        { operator: 'equal', value: 'Approved', quantifier: 'any' },
        'a selected option takes no quantifier',
      ],
      [
        'the count quantifier',
        { operator: 'equal', value: 'Approved', quantifier: 'count' },
        'a selected option takes no quantifier',
      ],
      [
        'an operator that does not apply',
        { operator: 'contains', value: 'Appr' },
        'the "contains" operator does not apply to a selected option',
      ],
      ['an empty option', { operator: 'equal', value: '' }, 'the "equal" operator takes an option'],
      [
        'an empty list',
        { operator: 'in', value: [] },
        'the "in" operator takes a non-empty list of options',
      ],
      [
        'a relation path',
        { operator: 'equal', value: 'Approved', relationPath: ['owner'] },
        'only a record source follows a relation path',
      ],
    ])('rejects %s', (_label, condition, message) => {
      const result = parseSelectedOptionCondition(condition);

      expect(!result.success && result.error.issues.map(issue => issue.message)).toEqual([message]);
    });
  });

  describe('a sub-workflow End source', () => {
    function parseEndCondition(condition: Record<string, unknown>) {
      return ConditionStepDefinitionSchema.safeParse({
        ...base,
        preRecordedArgs: {
          ...preRecordedArgs,
          optionConditions: [
            {
              option: 'High value',
              aggregator: 'and',
              conditions: [
                {
                  sourceType: 'sub-workflow',
                  sourceStepId: 'call-1',
                  fieldName: 'end',
                  ...condition,
                },
              ],
            },
          ],
        },
      });
    }

    it.each([
      ['equal', 'end-1'],
      ['not_equal', 'end-1'],
      ['in', ['end-1', 'end-2']],
      ['not_in', ['end-1']],
    ])('accepts %s with %j', (operator, value) => {
      const result = parseEndCondition({ operator, value });

      expect(result.success).toBe(true);
      expect(
        result.success && result.data.preRecordedArgs?.optionConditions[0].conditions[0],
      ).toEqual({
        sourceType: 'sub-workflow',
        sourceStepId: 'call-1',
        fieldName: 'end',
        operator,
        value,
      });
    });

    it('reports a missing value once, not also as a malformed one', () => {
      const result = parseEndCondition({ operator: 'equal' });

      expect(result.success).toBe(false);
      expect(!result.success && result.error.issues.map(issue => issue.message)).toEqual([
        'value is required for the "equal" operator',
      ]);
    });

    it('rejects a field other than end', () => {
      const result = parseEndCondition({ fieldName: 'status', operator: 'equal', value: 'end-1' });

      expect(result.success).toBe(false);
      expect(JSON.stringify(!result.success && result.error.issues)).toContain('fieldName');
    });

    it.each(['any', 'every', 'none'])('rejects the %s quantifier', quantifier => {
      const result = parseEndCondition({ operator: 'equal', value: 'end-1', quantifier });

      expect(result.success).toBe(false);
      expect(!result.success && result.error.issues).toEqual([
        expect.objectContaining({
          path: expect.arrayContaining(['quantifier']),
          message: 'a sub-workflow end takes no quantifier',
        }),
      ]);
    });

    it.each(['greater_than', 'contains', 'present'])('rejects the %s operator', operator => {
      const result = parseEndCondition({ operator, value: 'end-1' });

      expect(result.success).toBe(false);
      expect(JSON.stringify(!result.success && result.error.issues)).toContain(
        `the \\"${operator}\\" operator does not apply to a sub-workflow end`,
      );
    });

    it.each([
      ['equal', ['end-1']],
      ['not_equal', ''],
      ['in', 'end-1'],
      ['not_in', []],
      ['in', ['end-1', 2]],
    ])('rejects %s with the malformed value %j', (operator, value) => {
      const result = parseEndCondition({ operator, value });

      expect(result.success).toBe(false);
      expect(JSON.stringify(!result.success && result.error.issues)).toContain('"value"');
    });
  });

  describe('a Task source', () => {
    function parseTaskCondition(condition: Record<string, unknown>) {
      return ConditionStepDefinitionSchema.safeParse({
        ...base,
        preRecordedArgs: {
          ...preRecordedArgs,
          optionConditions: [
            {
              option: 'High value',
              aggregator: 'and',
              conditions: [{ sourceType: 'task', sourceStepId: 'task-1', ...condition }],
            },
          ],
        },
      });
    }

    const issuesOf = (condition: Record<string, unknown>) =>
      parseTaskCondition(condition).error?.issues.map(({ path, message }) => ({
        key: path.at(-1),
        message,
      }));

    it.each([
      ['selectedOption', 'equal', 'opt-1'],
      ['selectedOption', 'not_equal', 'opt-1'],
      ['selectedOption', 'in', ['opt-1', 'opt-2']],
      ['selectedOption', 'not_in', ['opt-1']],
      ['selectedOptions', 'includes', 'opt-1'],
      ['selectedOptions', 'not_includes', 'opt-1'],
      ['selectedOptions', 'includes_any', ['opt-1', 'opt-2']],
      ['selectedOptions', 'includes_all', ['opt-1']],
    ])('accepts %s %s with %j', (fieldName, operator, value) => {
      const result = parseTaskCondition({ fieldName, operator, value });

      expect(result.data?.preRecordedArgs?.optionConditions[0].conditions[0]).toEqual({
        sourceType: 'task',
        sourceStepId: 'task-1',
        fieldName,
        operator,
        value,
      });
    });

    it('leaves out the labels copied next to the value', () => {
      const result = parseTaskCondition({
        fieldName: 'selectedOption',
        operator: 'equal',
        value: 'opt-1',
        valueLabels: ['Approved'],
      });

      expect(result.data?.preRecordedArgs?.optionConditions[0].conditions[0]).toEqual({
        sourceType: 'task',
        sourceStepId: 'task-1',
        fieldName: 'selectedOption',
        operator: 'equal',
        value: 'opt-1',
      });
    });

    it('rejects a condition without a field', () => {
      expect(issuesOf({ operator: 'equal', value: 'opt-1' })).toEqual([
        {
          key: 'fieldName',
          message: 'a task source only exposes the "selectedOption" and "selectedOptions" fields',
        },
      ]);
    });

    it('rejects the "count" quantifier', () => {
      expect(
        issuesOf({
          fieldName: 'selectedOption',
          operator: 'equal',
          value: 'opt-1',
          quantifier: 'count',
        }),
      ).toEqual([{ key: 'quantifier', message: 'a task source takes no quantifier' }]);
    });

    it.each(['userInput', 'end', 'constructor'])('rejects the "%s" field', fieldName => {
      expect(issuesOf({ fieldName, operator: 'equal', value: 'opt-1' })).toEqual([
        {
          key: 'fieldName',
          message: 'a task source only exposes the "selectedOption" and "selectedOptions" fields',
        },
      ]);
    });

    it.each([
      ['selectedOption', 'includes', 'opt-1'],
      ['selectedOption', 'includes_any', ['opt-1']],
      ['selectedOption', 'includes_all', ['opt-1']],
      ['selectedOption', 'contains', 'opt-1'],
      ['selectedOption', 'present', undefined],
      ['selectedOptions', 'equal', 'opt-1'],
      ['selectedOptions', 'not_in', ['opt-1']],
      ['selectedOptions', 'blank', undefined],
    ])('rejects on %s the %s operator', (fieldName, operator, value) => {
      expect(issuesOf({ fieldName, operator, value })).toEqual([
        {
          key: 'operator',
          message: `the "${operator}" operator does not apply to the "${fieldName}" field of a task`,
        },
      ]);
    });

    it.each([
      ['selectedOption', 'equal', ['opt-1']],
      ['selectedOption', 'not_equal', ''],
      ['selectedOptions', 'includes', ['opt-1']],
      ['selectedOptions', 'not_includes', 1],
    ])('rejects %s %s with %j, which is not one option id', (fieldName, operator, value) => {
      expect(issuesOf({ fieldName, operator, value })).toEqual([
        { key: 'value', message: `the "${operator}" operator takes an option id` },
      ]);
    });

    it.each([
      ['selectedOption', 'in', 'opt-1'],
      ['selectedOption', 'not_in', []],
      ['selectedOptions', 'includes_any', ['opt-1', 2]],
      ['selectedOptions', 'includes_all', 'opt-1'],
    ])('rejects %s %s with %j, which is not a list of option ids', (fieldName, operator, value) => {
      expect(issuesOf({ fieldName, operator, value })).toEqual([
        {
          key: 'value',
          message: `the "${operator}" operator takes a non-empty list of option ids`,
        },
      ]);
    });

    it('reports a missing value once', () => {
      expect(issuesOf({ fieldName: 'selectedOption', operator: 'equal' })).toEqual([
        { key: 'value', message: 'value is required for the "equal" operator' },
      ]);
    });

    it('rejects a quantifier', () => {
      expect(
        issuesOf({
          fieldName: 'selectedOption',
          operator: 'equal',
          value: 'opt-1',
          quantifier: 'any',
        }),
      ).toEqual([{ key: 'quantifier', message: 'a task source takes no quantifier' }]);
    });

    it.each([
      ['get-data', 'includes'],
      ['get-data', 'not_includes'],
      ['get-data', 'includes_any'],
      ['record', 'includes'],
      ['record', 'not_includes'],
      ['record', 'includes_any'],
    ])('keeps the task operators off a %s source: %s', (sourceType, operator) => {
      expect(issuesOf({ sourceType, fieldName: 'tags', operator, value: 'vip' })).toEqual([
        { key: 'operator', message: `the "${operator}" operator only applies to a task source` },
      ]);
    });
  });

  it('rejects preRecordedArgs missing fallbackOption', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'manual',
      preRecordedArgs: { optionConditions: preRecordedArgs.optionConditions },
    });

    expect(result.success).toBe(false);
  });

  it('rejects an option with an unknown aggregator', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'manual',
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [{ ...preRecordedArgs.optionConditions[0], aggregator: 'xor' }],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects an option with zero conditions', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'manual',
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [{ option: 'High value', aggregator: 'and', conditions: [] }],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects preRecordedArgs with zero optionConditions', () => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'manual',
      preRecordedArgs: { ...preRecordedArgs, optionConditions: [] },
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(!result.success && result.error.issues)).toContain('optionConditions');
  });

  it.each([
    'equal',
    'not_equal',
    'greater_than',
    'less_than',
    'in',
    'not_in',
    'includes_all',
    'contains',
    'not_contains',
    'starts_with',
    'ends_with',
    'i_contains',
    'before',
    'after',
    'previous_x_days',
    'previous_x_days_to_date',
    'before_x_hours_ago',
    'after_x_hours_ago',
  ])('rejects a "%s" condition with no value', operator => {
    const result = ConditionStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'manual',
      preRecordedArgs: {
        ...preRecordedArgs,
        optionConditions: [
          {
            option: 'High value',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-data-1', fieldName: 'amount', operator }],
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it.each(['present', 'blank', 'past', 'future', 'today', 'yesterday'])(
    'accepts a value-less "%s" condition',
    operator => {
      const result = ConditionStepDefinitionSchema.safeParse({
        ...base,
        executionType: 'manual',
        preRecordedArgs: {
          ...preRecordedArgs,
          optionConditions: [
            {
              option: 'High value',
              aggregator: 'or',
              conditions: [{ sourceStepId: 'get-data-1', fieldName: 'amount', operator }],
            },
          ],
        },
      });

      expect(result.success).toBe(true);
    },
  );

  it('still accepts a condition with no preRecordedArgs at all', () => {
    expect(
      ConditionStepDefinitionSchema.safeParse({ ...base, executionType: 'fully-automated' })
        .success,
    ).toBe(true);
  });
});

describe('LoadRelatedRecordStepDefinitionSchema executionType', () => {
  const base = { type: StepType.LoadRelatedRecord as const };

  it('parses each valid execution mode to its own value', () => {
    expect(
      LoadRelatedRecordStepDefinitionSchema.parse({ ...base, executionType: 'manual' })
        .executionType,
    ).toBe(StepExecutionMode.Manual);
    expect(
      LoadRelatedRecordStepDefinitionSchema.parse({
        ...base,
        executionType: 'automated-with-confirmation',
      }).executionType,
    ).toBe(StepExecutionMode.AutomatedWithConfirmation);
    expect(
      LoadRelatedRecordStepDefinitionSchema.parse({ ...base, executionType: 'fully-automated' })
        .executionType,
    ).toBe(StepExecutionMode.FullyAutomated);
  });

  it('defaults a missing executionType to AutomatedWithConfirmation', () => {
    expect(LoadRelatedRecordStepDefinitionSchema.parse(base).executionType).toBe(
      StepExecutionMode.AutomatedWithConfirmation,
    );
  });

  // No `.catch` on the enum: an invalid value must be rejected, not silently coerced to
  // AutomatedWithConfirmation (which would turn AI prefill back on for a `manual` typo).
  it('rejects an invalid executionType instead of coercing it', () => {
    const result = LoadRelatedRecordStepDefinitionSchema.safeParse({
      ...base,
      executionType: 'not-a-mode',
    });

    expect(result.success).toBe(false);
  });
});

describe('UpdateRecordStepDefinitionSchema multi-field preRecordedArgs', () => {
  const base = { type: StepType.UpdateRecord as const };

  it('keeps fieldNames and values as given', () => {
    const parsed = UpdateRecordStepDefinitionSchema.parse({
      ...base,
      preRecordedArgs: { fieldNames: ['status', 'age'], values: { status: 'active', age: null } },
    });

    expect(parsed.preRecordedArgs).toEqual({
      fieldNames: ['status', 'age'],
      values: { status: 'active', age: null },
    });
  });

  it('rejects an empty fieldNames list', () => {
    const result = UpdateRecordStepDefinitionSchema.safeParse({
      ...base,
      preRecordedArgs: { fieldNames: [], values: {} },
    });

    expect(result.success).toBe(false);
  });

  it('rejects an empty field name', () => {
    const result = UpdateRecordStepDefinitionSchema.safeParse({
      ...base,
      preRecordedArgs: { fieldNames: ['status', ''], values: { status: 'active' } },
    });

    expect(result.success).toBe(false);
  });
});

describe('GuidanceStepDefinitionSchema executionType', () => {
  const base = { type: StepType.Guidance as const };

  it('parses each valid execution mode to its own value', () => {
    expect(
      GuidanceStepDefinitionSchema.parse({ ...base, executionType: 'manual' }).executionType,
    ).toBe(StepExecutionMode.Manual);
    expect(
      GuidanceStepDefinitionSchema.parse({ ...base, executionType: 'automated-with-confirmation' })
        .executionType,
    ).toBe(StepExecutionMode.AutomatedWithConfirmation);
    expect(
      GuidanceStepDefinitionSchema.parse({ ...base, executionType: 'fully-automated' })
        .executionType,
    ).toBe(StepExecutionMode.FullyAutomated);
  });

  it('defaults a missing executionType to Manual', () => {
    expect(GuidanceStepDefinitionSchema.parse(base).executionType).toBe(StepExecutionMode.Manual);
  });

  it('rejects an invalid executionType instead of coercing it', () => {
    expect(
      GuidanceStepDefinitionSchema.safeParse({ ...base, executionType: 'not-a-mode' }).success,
    ).toBe(false);
  });
});

describe('GuidanceStepDefinitionSchema input type', () => {
  const base = { type: StepType.Guidance as const };
  const options = [
    { id: 'opt-passport', label: 'Passport', color: '#00ff00' },
    { id: 'opt-rib', label: 'RIB', color: null },
  ];

  it('keeps a definition without inputType or options as today', () => {
    const step = GuidanceStepDefinitionSchema.parse({ ...base, inputType: null, options: null });

    expect(step.inputType).toBeUndefined();
    expect(step.options).toBeUndefined();
    expect(isChoiceGuidanceStep(step)).toBe(false);
  });

  it('keeps a free-text definition, which is not a choice step', () => {
    const step = GuidanceStepDefinitionSchema.parse({ ...base, inputType: 'free-text' });

    expect(step.inputType).toBe('free-text');
    expect(isChoiceGuidanceStep(step)).toBe(false);
  });

  it.each(['single-choice', 'multiple-choice'])('parses a %s definition with its options', type => {
    const step = GuidanceStepDefinitionSchema.parse({ ...base, inputType: type, options });

    expect(step).toMatchObject({
      inputType: type,
      options: [
        { id: 'opt-passport', label: 'Passport', color: '#00ff00' },
        { id: 'opt-rib', label: 'RIB', color: undefined },
      ],
    });
    expect(isChoiceGuidanceStep(step)).toBe(true);
  });

  it.each([[undefined], [null], [[]]])('rejects a choice definition with options=%p', value => {
    const result = GuidanceStepDefinitionSchema.safeParse({
      ...base,
      inputType: 'single-choice',
      options: value,
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ['options'],
      message: 'a single-choice step needs at least one option',
    });
  });

  it('rejects a choice definition whose option ids repeat', () => {
    const result = GuidanceStepDefinitionSchema.safeParse({
      ...base,
      inputType: 'multiple-choice',
      options: [
        { id: 'opt-1', label: 'A' },
        { id: 'opt-1', label: 'B' },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe('option ids must be unique');
  });

  it('rejects an option with a blank label', () => {
    const result = GuidanceStepDefinitionSchema.safeParse({
      ...base,
      inputType: 'single-choice',
      options: [{ id: 'opt-1', label: '   ' }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects an unknown inputType instead of running it as free text', () => {
    expect(GuidanceStepDefinitionSchema.safeParse({ ...base, inputType: 'date' }).success).toBe(
      false,
    );
  });
});

describe('ConditionStepDefinitionSchema condition groups', () => {
  const base = { type: StepType.Condition as const, options: ['Escalate', 'Otherwise'] };
  const risk = { sourceStepId: 'get-kyc', fieldName: 'risk', operator: 'equal', value: 'high' };
  const country = {
    sourceStepId: 'get-kyc',
    fieldName: 'country',
    operator: 'in',
    value: ['FR', 'BE'],
  };
  const parseOption = (conditions: unknown[]) =>
    ConditionStepDefinitionSchema.safeParse({
      ...base,
      preRecordedArgs: {
        optionConditions: [{ option: 'Escalate', aggregator: 'and', conditions }],
        fallbackOption: 'Otherwise',
      },
    });

  it('accepts a group among the conditions of an option and round-trips it', () => {
    const result = parseOption([risk, { aggregator: 'or', conditions: [country, risk] }]);

    const asGetData = { sourceType: 'get-data' };
    expect(result.success && result.data.preRecordedArgs?.optionConditions[0].conditions).toEqual([
      { ...risk, ...asGetData },
      {
        aggregator: 'or',
        conditions: [
          { ...country, ...asGetData },
          { ...risk, ...asGetData },
        ],
      },
    ]);
  });

  it('accepts a group nested in a group, as the stored model has no depth limit', () => {
    const result = parseOption([
      { aggregator: 'or', conditions: [risk, { aggregator: 'and', conditions: [country] }] },
    ]);

    expect(result.success).toBe(true);
  });

  it('rejects an empty group, which would read as match nothing or match everything', () => {
    const result = parseOption([risk, { aggregator: 'or', conditions: [] }]);

    expect(result.success).toBe(false);
  });

  it('rejects a group with an unknown aggregator', () => {
    const result = parseOption([{ aggregator: 'xor', conditions: [risk] }]);

    expect(result.success).toBe(false);
  });

  it('applies the condition rules inside a group', () => {
    const result = parseOption([
      { aggregator: 'or', conditions: [{ ...country, operator: 'equal', value: undefined }] },
    ]);

    expect(result.success).toBe(false);
    expect(JSON.stringify(!result.success && result.error.issues)).toContain('value is required');
  });

  it('accepts a sub-workflow End condition inside a group', () => {
    const end = {
      sourceType: 'sub-workflow',
      sourceStepId: 'call-1',
      fieldName: 'end',
      operator: 'in',
      value: ['end-approved'],
    };

    const result = parseOption([{ aggregator: 'or', conditions: [risk, end] }]);

    expect(result.success && result.data.preRecordedArgs?.optionConditions[0].conditions).toEqual([
      { aggregator: 'or', conditions: [{ ...risk, sourceType: 'get-data' }, end] },
    ]);
  });

  it('applies the sub-workflow End rules inside a group, naming the field at fault', () => {
    const result = parseOption([
      {
        aggregator: 'and',
        conditions: [
          risk,
          {
            sourceType: 'sub-workflow',
            sourceStepId: 'call-1',
            fieldName: 'end',
            operator: 'greater_than',
            value: 'end-1',
          },
        ],
      },
    ]);

    expect(!result.success && result.error.issues).toEqual([
      expect.objectContaining({
        path: [
          'preRecordedArgs',
          'optionConditions',
          0,
          'conditions',
          0,
          'conditions',
          1,
          'operator',
        ],
        message: 'the "greater_than" operator does not apply to a sub-workflow end',
      }),
    ]);
  });

  it.each([
    ['sourceType', { ...risk, sourceType: 'unknown-source' }],
    ['operator', { ...risk, operator: 'unknown-operator' }],
  ])('names the field at fault when a condition has an unknown %s', (field, condition) => {
    const result = parseOption([{ aggregator: 'or', conditions: [condition] }]);

    expect(!result.success && result.error.issues.map(issue => issue.path)).toEqual([
      ['preRecordedArgs', 'optionConditions', 0, 'conditions', 0, 'conditions', 0, field],
    ]);
  });

  it('names the field at fault in a malformed group rather than reading it as a condition', () => {
    const result = parseOption([{ aggregator: 'xor', conditions: [risk] }]);

    expect(!result.success && result.error.issues.map(issue => issue.path)).toEqual([
      ['preRecordedArgs', 'optionConditions', 0, 'conditions', 0, 'aggregator'],
    ]);
  });
});

describe('the Multiple flag and the condition quantifier', () => {
  it('keeps the Multiple flag of a Load Related Record step', () => {
    const parsed = LoadRelatedRecordStepDefinitionSchema.parse({
      type: StepType.LoadRelatedRecord,
      preRecordedArgs: { relationName: 'ubos', multiple: true },
    });

    expect(parsed.preRecordedArgs?.multiple).toBe(true);
  });

  // PRD-2790: a load saved while PRD-2399's Skip/Stop setting was drafted still parses.
  it.each([['skip'], ['stop'], [null], ['later']])(
    'drops the no-record setting %p a load was saved with',
    value => {
      const parsed = LoadRelatedRecordStepDefinitionSchema.parse({
        type: StepType.LoadRelatedRecord,
        preRecordedArgs: { relationName: 'ubos', ifNoRecords: value },
      });

      expect(parsed.preRecordedArgs).toEqual({ relationName: 'ubos' });
    },
  );

  const conditionWith = (quantifier: unknown) => ({
    type: StepType.Condition,
    options: ['Escalate', 'Approve'],
    preRecordedArgs: {
      optionConditions: [
        {
          option: 'Escalate',
          aggregator: 'and',
          conditions: [
            { sourceStepId: 'get-ubos', fieldName: 'pep', operator: 'present', quantifier },
          ],
        },
      ],
      fallbackOption: 'Approve',
    },
  });

  it.each(['any', 'every', 'none'])('keeps the "%s" quantifier of a condition', quantifier => {
    const parsed = ConditionStepDefinitionSchema.parse(conditionWith(quantifier));

    expect(parsed.preRecordedArgs?.optionConditions[0].conditions[0]).toMatchObject({ quantifier });
  });

  it('refuses a quantifier outside any, every and none', () => {
    expect(ConditionStepDefinitionSchema.safeParse(conditionWith('some')).success).toBe(false);
  });
});

describe('the relation path of a record step', () => {
  describe.each([
    ['Get Data', ReadRecordStepDefinitionSchema, StepType.ReadRecord],
    ['Update Data', UpdateRecordStepDefinitionSchema, StepType.UpdateRecord],
    ['Trigger Action', TriggerActionStepDefinitionSchema, StepType.TriggerAction],
    ['Load Related Record', LoadRelatedRecordStepDefinitionSchema, StepType.LoadRelatedRecord],
  ])('on %s', (_label, schema, type) => {
    const parse = (preRecordedArgs: Record<string, unknown>) =>
      schema.safeParse({ type, preRecordedArgs });

    it('keeps a path of up to three relations', () => {
      const result = parse({
        selectedRecordStepId: 'workflow-start',
        relationPath: ['claim', 'card', 'initiator'],
      });

      expect(result.success).toBe(true);
      expect(result.data?.preRecordedArgs).toMatchObject({
        relationPath: ['claim', 'card', 'initiator'],
      });
    });

    it.each([
      ['more than three relations', ['a', 'b', 'c', 'd']],
      ['no relation', []],
      ['an empty relation name', ['customer', '']],
    ])('refuses a path with %s', (_case, relationPath) => {
      expect(parse({ selectedRecordStepId: 'workflow-start', relationPath }).success).toBe(false);
    });

    it('refuses a path without a record to start from', () => {
      const result = parse({ relationPath: ['customer'] });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({
        path: ['preRecordedArgs', 'relationPath'],
        message: 'a relation path needs a selectedRecordStepId to start from',
      });
    });
  });
});
