import type HttpRequester from '../../src/http-requester';

import describeActionForm from '../../src/action-fields/form-description';
import Collection from '../../src/domains/collection';

async function actionWithFields(fields: Record<string, unknown>[]) {
  const httpRequester = { query: jest.fn(), stream: jest.fn() } as unknown as HttpRequester;
  const collection = new Collection({
    name: 'users',
    httpRequester,
    actionEndpoints: {
      users: {
        act: {
          id: 'users-act',
          name: 'act',
          endpoint: '/forest/actions/act',
          hooks: { load: false, change: [] },
          fields,
        },
      },
    } as never,
  });

  return collection.action('act');
}

const field = (overrides: Record<string, unknown>) => ({
  field: 'name',
  type: 'String',
  isRequired: false,
  isReadOnly: false,
  ...overrides,
});

describe('describeActionForm', () => {
  it('should describe a field with its raw and effective types, value and description', async () => {
    const action = await actionWithFields([
      field({
        field: 'proof',
        defaultValue: 'x',
        isRequired: true,
        description: 'A scan',
        widgetEdit: { name: 'file picker', parameters: {} },
      }),
    ]);

    expect(describeActionForm(action).fields).toEqual([
      {
        name: 'proof',
        type: 'String',
        effectiveType: 'File',
        value: 'x',
        isRequired: true,
        description: 'A scan',
        widget: 'file picker',
      },
    ]);
  });

  it('should give the label the agent sent for a field', async () => {
    const action = await actionWithFields([field({ field: 'amount_id', label: 'Refund amount' })]);

    expect(describeActionForm(action).fields[0].label).toBe('Refund amount');
  });

  it('should give no label when the agent sent none', async () => {
    const action = await actionWithFields([field({ field: 'amount' })]);

    expect(describeActionForm(action).fields[0]).not.toHaveProperty('label');
  });

  it.each([
    ['an Enum', 'Enum'],
    ['an Enum list', ['Enum']],
  ])('should give the options of %s', async (_, type) => {
    const action = await actionWithFields([field({ type, enums: ['low', 'high'] })]);

    expect(describeActionForm(action).fields[0].enumValues).toEqual(['low', 'high']);
  });

  it('should give null options to an Enum the agent sent none for', async () => {
    const action = await actionWithFields([field({ type: 'Enum' })]);

    expect(describeActionForm(action).fields[0].enumValues).toBeNull();
  });

  it('should give the choices of a choice widget, value and label', async () => {
    const action = await actionWithFields([
      field({
        widgetEdit: {
          name: 'dropdown',
          parameters: { static: { options: [{ label: 'Low', value: 'low' }, 'high'] } },
        },
      }),
    ]);

    expect(describeActionForm(action).fields[0].allowedValues).toEqual([
      { value: 'low', label: 'Low' },
      { value: 'high', label: 'high' },
    ]);
  });

  it.each([
    ['File', 'File'],
    [['File'], 'FileList'],
    ['String', 'File'],
    [['String'], 'FileList'],
  ])(
    'should give the file picker limits of a field declared as %j',
    async (type, effectiveType) => {
      const action = await actionWithFields([
        field({
          type,
          widgetEdit: {
            name: 'file picker',
            parameters: { filesSizeLimit: 5, filesExtensions: ['pdf'], filesCountLimit: 3 },
          },
        }),
      ]);

      expect(describeActionForm(action).fields[0]).toMatchObject({
        type,
        effectiveType,
        maxSizeMb: 5,
        extensions: ['pdf'],
        maxCount: 3,
      });
    },
  );

  it('should give only the file picker limits that are set', async () => {
    const action = await actionWithFields([
      field({
        type: 'File',
        widgetEdit: {
          name: 'file picker',
          parameters: { filesSizeLimit: 5, filesExtensions: null, filesCountLimit: null },
        },
      }),
    ]);

    const [described] = describeActionForm(action).fields;

    expect(described.maxSizeMb).toBe(5);
    expect(described).not.toHaveProperty('extensions');
    expect(described).not.toHaveProperty('maxCount');
  });

  const limits = { filesSizeLimit: 5, filesExtensions: ['pdf'], filesCountLimit: 3 };
  const nullLimits = { filesSizeLimit: null, filesExtensions: null, filesCountLimit: null };
  const emptyLimits = { filesSizeLimit: 0, filesExtensions: [], filesCountLimit: 0 };
  const mistypedLimits = { filesSizeLimit: '5', filesExtensions: 'pdf', filesCountLimit: '3' };

  it.each([
    ['limits set to null', 'File', { name: 'file picker', parameters: nullLimits }],
    ['limits set to 0 or empty', 'File', { name: 'file picker', parameters: emptyLimits }],
    ['limits of another type', 'File', { name: 'file picker', parameters: mistypedLimits }],
    [
      'extensions that are not all strings',
      'File',
      { name: 'file picker', parameters: { filesExtensions: ['pdf', null] } },
    ],
    ['no parameters', 'File', { name: 'file picker' }],
    ['no widget', 'File', null],
    ['another widget', 'String', { name: 'text editor', parameters: limits }],
    [
      'a file picker on a type that holds no file',
      'Json',
      { name: 'file picker', parameters: limits },
    ],
  ])('should give no file picker limit to a field with %s', async (_, type, widgetEdit) => {
    const action = await actionWithFields([field({ type, widgetEdit })]);

    const [described] = describeActionForm(action).fields;

    expect(described).not.toHaveProperty('maxSizeMb');
    expect(described).not.toHaveProperty('extensions');
    expect(described).not.toHaveProperty('maxCount');
  });

  it('should tell a dropdown that searches its options on the agent', async () => {
    const action = await actionWithFields([
      field({
        widgetEdit: {
          name: 'dropdown',
          parameters: { searchType: 'dynamic', static: { options: ['low'] } },
        },
      }),
    ]);

    expect(describeActionForm(action).fields[0]).toMatchObject({
      widget: 'dropdown',
      searchType: 'dynamic',
    });
  });

  it('should give no search type to a dropdown with static options', async () => {
    const action = await actionWithFields([
      field({
        widgetEdit: {
          name: 'dropdown',
          parameters: { searchType: null, static: { options: ['low'] } },
        },
      }),
    ]);

    expect(describeActionForm(action).fields[0]).not.toHaveProperty('searchType');
  });

  it('should list the required fields left without a value', async () => {
    const action = await actionWithFields([
      field({ field: 'a', isRequired: true }),
      field({ field: 'b', isRequired: true, defaultValue: '' }),
      field({ field: 'c', isRequired: true, defaultValue: 0 }),
      field({ field: 'd' }),
    ]);

    const form = describeActionForm(action);

    expect(form.requiredFields).toEqual(['a']);
    expect(form.canExecute).toBe(false);
  });

  it('should read a value override instead of the field value', async () => {
    const action = await actionWithFields([field({ field: 'proof', isRequired: true })]);

    const form = describeActionForm(action, { proof: 'handle' });

    expect(form.fields[0].value).toBe('handle');
    expect(form.canExecute).toBe(true);
  });

  it('should not take an inherited member for an override', async () => {
    const action = await actionWithFields([field({ field: 'toString', isRequired: true })]);

    expect(describeActionForm(action).requiredFields).toEqual(['toString']);
  });

  it('should not let a form with an invalid value execute', async () => {
    const action = await actionWithFields([field({ field: 'amount', type: 'Number' })]);
    await action.setFields({ amount: '12' });

    expect(describeActionForm(action)).toMatchObject({
      requiredFields: [],
      invalidValues: [{ field: 'amount', expected: 'a number' }],
      canExecute: false,
    });
  });
});
