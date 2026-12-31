import type { ActionForm } from '../../src/action/agent-action-client';
import type { ForestServerActionFormLayoutElement } from '@forestadmin/forestadmin-client';

import FieldGetter from '@forestadmin/agent-client/dist/action-fields/field-getter';
import describeActionForm from '@forestadmin/agent-client/dist/action-fields/form-description';

import { mapActionForm } from '../../src/action/action-form-mapper';

const logger = jest.fn();

beforeEach(() => logger.mockClear());

interface FakeField {
  name: string;
  type: string | [string];
  value: unknown;
  isRequired: boolean;
  enumValues?: string[];
  widgetEdit?: { name: string; parameters: Record<string, unknown> };
}

function fieldStub(f: FakeField) {
  const getter = new FieldGetter({
    field: f.name,
    type: f.type,
    isRequired: f.isRequired,
    isReadOnly: false,
    widgetEdit: f.widgetEdit,
  });

  return {
    getName: () => f.name,
    getType: () => f.type,
    getEffectiveTypeName: () => getter.getEffectiveTypeName(),
    getReference: () => null,
    getValue: () => f.value,
    isRequired: () => f.isRequired,
    getPlainField: () => (f.widgetEdit ? { widgetEdit: f.widgetEdit } : {}),
    getMultipleChoiceField: () => ({
      getOptions: () => (f.widgetEdit?.parameters.static as { options?: unknown[] })?.options,
    }),
  };
}

function actionWith(fields: FakeField[]): ActionForm {
  const reader = {
    getFields: () => fields.map(fieldStub),
    getEnumField: (name: string) => ({
      getOptions: () => fields.find(f => f.name === name)?.enumValues,
    }),
  };

  return {
    tryToSetFields: async () => [],
    getLayout: () => ({ layout: [] }),
    describeForm(overrides?: Record<string, unknown>) {
      return describeActionForm(reader, overrides);
    },
  };
}

function mapForm(
  action: ActionForm,
  skippedFields: string[] = [],
  layout: ForestServerActionFormLayoutElement[] = [],
) {
  return mapActionForm(action, skippedFields, layout, logger);
}

describe('mapActionForm', () => {
  it('maps each field to name, type, value and isRequired', () => {
    const action = actionWith([{ name: 'reason', type: 'String', value: 'x', isRequired: true }]);

    const result = mapForm(action, [], []);

    expect(result.fields).toEqual([
      { name: 'reason', type: 'String', value: 'x', isRequired: true },
    ]);
  });

  it('emits enumValues for an Enum field, not for a String field without a choice widget', () => {
    const action = actionWith([
      { name: 'reason', type: 'String', value: null, isRequired: false },
      { name: 'status', type: 'Enum', value: null, isRequired: false, enumValues: ['a', 'b'] },
    ]);

    const result = mapForm(action, [], []);

    expect(result.fields[0]).not.toHaveProperty('enumValues');
    expect(result.fields[1]).toMatchObject({ name: 'status', enumValues: ['a', 'b'] });
  });

  it('emits enumValues for a legacy EnumList field, which the execute validator checks', () => {
    const action = actionWith([
      { name: 'tiers', type: 'EnumList', value: null, isRequired: false, enumValues: ['a', 'b'] },
    ]);

    const result = mapForm(action, [], []);

    expect(result.fields[0]).toMatchObject({ name: 'tiers', enumValues: ['a', 'b'] });
  });

  const dropdown = (options: unknown[], searchType: 'dynamic' | null = null) => ({
    name: 'dropdown',
    parameters: { searchType, static: { options } },
  });

  it('emits the option values of a String field with a static dropdown, not their labels', () => {
    const action = actionWith([
      {
        name: 'reasonCode',
        type: 'String',
        value: null,
        isRequired: true,
        widgetEdit: dropdown([
          { label: 'Customer request', value: 'CUSTOMER_REQUEST' },
          { label: 'Fraud suspicion', value: 'FRAUD' },
          'OTHER',
        ]),
      },
    ]);

    const result = mapForm(action);

    expect(result.fields[0]).toEqual({
      name: 'reasonCode',
      type: 'String',
      value: null,
      isRequired: true,
      enumValues: ['CUSTOMER_REQUEST', 'FRAUD', 'OTHER'],
      enumLabels: ['Customer request', 'Fraud suspicion', 'OTHER'],
    });
  });

  it('drops an option without a string value from both enumValues and enumLabels', () => {
    const action = actionWith([
      {
        name: 'reasonCode',
        type: 'String',
        value: null,
        isRequired: false,
        widgetEdit: dropdown([
          { label: 'None', value: null },
          { label: 'Fraud suspicion', value: 'FRAUD' },
        ]),
      },
    ]);

    const result = mapForm(action);

    expect(result.fields[0]).toMatchObject({
      enumValues: ['FRAUD'],
      enumLabels: ['Fraud suspicion'],
    });
  });

  it('keeps the enumValues of an Enum field that also has a dropdown widget', () => {
    const action = actionWith([
      {
        name: 'status',
        type: 'Enum',
        value: null,
        isRequired: false,
        enumValues: ['a', 'b'],
        widgetEdit: dropdown([{ label: 'Other', value: 'other' }]),
      },
    ]);

    const result = mapForm(action);

    expect(result.fields[0].enumValues).toEqual(['a', 'b']);
    expect(result.fields[0]).not.toHaveProperty('enumLabels');
  });

  it.each([
    ['a dynamic dropdown', 'String', dropdown(['a'], 'dynamic')],
    [
      'a radio group',
      'String',
      { name: 'radio button', parameters: { static: { options: ['a'] } } },
    ],
    [
      'a checkbox group',
      ['String'],
      { name: 'checkboxes', parameters: { static: { options: ['a'] } } },
    ],
    ['a Number dropdown', 'Number', dropdown([{ label: 'One', value: 1 }])],
    ['a String list dropdown', ['String'], dropdown(['a'])],
    ['a static dropdown without options', 'String', dropdown([])],
  ])('emits no enumValues nor enumLabels for %s', (_, type, widgetEdit) => {
    const action = actionWith([
      { name: 'f', type: type as string, value: null, isRequired: false, widgetEdit },
    ]);

    const result = mapForm(action);

    expect(result.fields[0]).not.toHaveProperty('enumValues');
    expect(result.fields[0]).not.toHaveProperty('enumLabels');
  });

  const filePicker = (parameters: Record<string, unknown>) => ({ name: 'file picker', parameters });
  const fieldOf = (type: string | [string], widgetEdit?: FakeField['widgetEdit']) =>
    mapForm(actionWith([{ name: 'proof', type, value: null, isRequired: false, widgetEdit }]))
      .fields[0];

  it('gives the size limit and the extensions of a File field, without the unset count', () => {
    const field = fieldOf(
      'File',
      filePicker({ filesSizeLimit: 5, filesExtensions: ['pdf'], filesCountLimit: null }),
    );

    expect(field).toEqual({
      name: 'proof',
      type: 'File',
      value: null,
      isRequired: false,
      maxSizeMb: 5,
      extensions: ['pdf'],
    });
  });

  it('gives the maximum number of files of a FileList field', () => {
    const field = fieldOf(
      ['File'],
      filePicker({ filesSizeLimit: null, filesExtensions: null, filesCountLimit: 3 }),
    );

    expect(field).toEqual({
      name: 'proof',
      type: ['File'],
      value: null,
      isRequired: false,
      maxCount: 3,
    });
  });

  it.each<[string | [string], string | [string]]>([
    ['String', 'File'],
    [['String'], ['File']],
  ])('gives a v1 file input declared as %j as %j, with its limits', (type, expected) => {
    const field = fieldOf(
      type,
      filePicker({ filesSizeLimit: 5, filesExtensions: ['pdf'], filesCountLimit: 3 }),
    );

    expect(field).toMatchObject({
      type: expected,
      maxSizeMb: 5,
      extensions: ['pdf'],
      maxCount: 3,
    });
  });

  it.each<[string, string | [string], FakeField['widgetEdit']]>([
    ['a File field without a widget', 'File', undefined],
    ['a String field without a widget', 'String', undefined],
    [
      'a String list field with another widget',
      ['String'],
      { name: 'input array', parameters: {} },
    ],
  ])('keeps the type and gives no file limit for %s', (_, type, widgetEdit) => {
    expect(fieldOf(type, widgetEdit)).toEqual({
      name: 'proof',
      type,
      value: null,
      isRequired: false,
    });
  });

  it('sets enumValues to null when an Enum field has no options', () => {
    const action = actionWith([{ name: 'status', type: 'Enum', value: null, isRequired: false }]);

    const result = mapForm(action, [], []);

    expect(result.fields[0].enumValues).toBeNull();
  });

  it('lists required fields whose resolved value is null or undefined and sets canExecute false', () => {
    const action = actionWith([
      { name: 'a', type: 'String', value: null, isRequired: true },
      { name: 'b', type: 'String', value: undefined, isRequired: true },
      { name: 'c', type: 'String', value: 'set', isRequired: true },
    ]);

    const result = mapForm(action, [], []);

    expect(result.requiredFields).toEqual(['a', 'b']);
    expect(result.canExecute).toBe(false);
  });

  it('treats an explicit empty string or 0 as present so canExecute is true', () => {
    const action = actionWith([
      { name: 'a', type: 'String', value: '', isRequired: true },
      { name: 'b', type: 'Number', value: 0, isRequired: true },
    ]);

    const result = mapForm(action, [], []);

    expect(result.requiredFields).toEqual([]);
    expect(result.canExecute).toBe(true);
  });

  it('names a value of the wrong type and sets canExecute false', () => {
    const action = actionWith([{ name: 'amount', type: 'Number', value: '12', isRequired: true }]);

    const result = mapForm(action, [], []);

    expect(result.requiredFields).toEqual([]);
    expect(result.invalidValues).toEqual([{ field: 'amount', expected: 'a number' }]);
    expect(result.canExecute).toBe(false);
  });

  it('passes skippedFields and non-html layout elements through unchanged', () => {
    const layout = [{ component: 'page', elements: [] }] as never;
    const action = actionWith([]);

    const result = mapForm(action, ['ghost'], layout);

    expect(result.skippedFields).toEqual(['ghost']);
    expect(result.layout).toEqual([{ component: 'page', elements: [] }]);
  });

  it('sanitizes htmlBlock content: safe markup kept, active markup stripped', () => {
    const layout = [
      {
        component: 'htmlBlock',
        content: '<p>Safe <b>markup</b></p><img src=x onerror="alert(1)"><script>alert(2)</script>',
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      { component: 'htmlBlock', content: '<p>Safe <b>markup</b></p>' },
    ]);
  });

  it('keeps the text of a textarea in htmlBlock content', () => {
    const layout = [
      {
        component: 'htmlBlock',
        content: '<textarea rows="3" disabled>https://example.com</textarea>',
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([{ component: 'htmlBlock', content: 'https://example.com' }]);
  });

  it('sanitizes htmlBlock content nested inside a page', () => {
    const layout = [
      {
        component: 'page',
        elements: [{ component: 'htmlBlock', content: '<svg onload="alert(1)"></svg><i>ok</i>' }],
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      { component: 'page', elements: [{ component: 'htmlBlock', content: '<i>ok</i>' }] },
    ]);
  });

  it('drops the elements of a page nested deeper than the sanitizable depth', () => {
    const deepest = { component: 'htmlBlock', content: '<script>alert(1)</script>' };
    const layout = [
      Array.from({ length: 12 }).reduce(
        (inner: unknown) => ({ component: 'page', elements: [inner] }),
        deepest,
      ),
    ] as never;

    const result = JSON.stringify(mapForm(actionWith([]), [], layout).layout);

    expect(result).not.toContain('script');
    expect(result).toContain('"elements":[]');
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Action layout elements dropped: nested deeper than the sanitizable depth',
      { limit: 10 },
    );
  });

  it('empties an htmlBlock whose content is not a string', () => {
    const layout = [{ component: 'htmlBlock', content: { evil: 1 } }] as never;

    expect(mapForm(actionWith([]), [], layout).layout).toEqual([
      { component: 'htmlBlock', content: '' },
    ]);
  });

  it('keeps presentational inline styles on an htmlBlock', () => {
    const layout = [
      {
        component: 'htmlBlock',
        content: '<div style="background:#16a34a;color:#fff;padding:12px">KYC Approved</div>',
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      {
        component: 'htmlBlock',
        content: '<div style="background:#16a34a;color:#fff;padding:12px">KYC Approved</div>',
      },
    ]);
  });

  it('drops style properties that can overlay the host page or carry a url', () => {
    const layout = [
      {
        component: 'htmlBlock',
        content:
          '<div style="position:fixed;top:0;z-index:9999;background:url(javascript:alert(1))">x</div>',
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([{ component: 'htmlBlock', content: '<div>x</div>' }]);
  });

  it('leaves a malformed layout element untouched instead of throwing', () => {
    const layout = [null, { component: 'page', elements: 'nope' }] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([null, { component: 'page', elements: 'nope' }]);
  });

  it('keeps forest utility classes on an htmlBlock and drops the others', () => {
    const layout = [
      {
        component: 'htmlBlock',
        content: '<p class="c-clr-1-4 l-mt modal">x</p><p class="ember-view">y</p>',
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      { component: 'htmlBlock', content: '<p class="c-clr-1-4 l-mt">x</p><p>y</p>' },
    ]);
  });

  it('truncates an htmlBlock to the remaining total layout html budget and logs it', () => {
    const layout = [
      { component: 'htmlBlock', content: 'a'.repeat(262140) },
      { component: 'htmlBlock', content: '<p>bcdef</p><script>alert(1)</script>' },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      { component: 'htmlBlock', content: 'a'.repeat(262140) },
      { component: 'htmlBlock', content: '<p>b</p>' },
    ]);
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Action layout html truncated: total layout html longer than the sanitizable size',
      { characters: 37, remaining: 4, limit: 262144 },
    );
  });

  it('empties htmlBlocks once the total layout html budget is spent', () => {
    const layout = [
      { component: 'htmlBlock', content: 'x'.repeat(262144) },
      { component: 'htmlBlock', content: '<p>after</p>' },
      {
        component: 'page',
        elements: [{ component: 'htmlBlock', content: '<i>nested</i>' }],
      },
    ] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([
      { component: 'htmlBlock', content: 'x'.repeat(262144) },
      { component: 'htmlBlock', content: '' },
      { component: 'page', elements: [{ component: 'htmlBlock', content: '' }] },
    ]);
  });

  it('empties an htmlBlock whose content is entirely active markup', () => {
    const layout = [{ component: 'htmlBlock', content: '<script>alert(1)</script>' }] as never;

    const result = mapForm(actionWith([]), [], layout);

    expect(result.layout).toEqual([{ component: 'htmlBlock', content: '' }]);
  });
});
