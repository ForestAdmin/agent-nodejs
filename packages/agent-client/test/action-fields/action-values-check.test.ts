import type HttpRequester from '../../src/http-requester';

import describeActionForm from '../../src/action-fields/form-description';
import Collection from '../../src/domains/collection';

async function formWith(fields: Record<string, unknown>[], values: Record<string, unknown> = {}) {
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
          fields: fields.map(field => ({ isRequired: false, isReadOnly: false, ...field })),
        },
      },
    } as never,
  });
  const action = await collection.action('act');
  await action.setFields(values);

  return action;
}

describe('the values check of describeActionForm', () => {
  it('should list the required fields left empty', async () => {
    const form = await formWith([
      { field: 'reason', type: 'String', isRequired: true },
      { field: 'note', type: 'String' },
    ]);

    expect(describeActionForm(form)).toMatchObject({
      requiredFields: ['reason'],
      invalidValues: [],
      canExecute: false,
    });
  });

  it.each([
    ['a Number', { type: 'Number' }, '12', 'a number'],
    ['a Boolean', { type: 'Boolean' }, 'yes', 'a boolean'],
    ['a String', { type: 'String' }, 12, 'a string'],
    ['an Enum', { type: 'Enum', enums: ['low', 'high'] }, 'mid', 'one of: low, high'],
    ['a list', { type: ['Number'] }, 3, 'an array of a number'],
    ['a Date', { type: 'Date' }, 12, 'an ISO 8601 date or time string'],
    ['an invalid Date', { type: 'Dateonly' }, new Date('nope'), 'an ISO 8601 date or time string'],
    ['an item of a list', { type: ['Number'] }, [1, 'x'], 'index 1 to be a number'],
    [
      'a reference',
      { type: 'String', reference: 'users.id' },
      { id: 1 },
      'a string holding a packed record id',
    ],
    [
      'a reference by number',
      { type: 'Number', reference: 'users.id' },
      7,
      'a string holding a packed record id',
    ],
  ])('should refuse %s of the wrong type', async (_, declared, value, expected) => {
    const form = await formWith([{ field: 'value', ...declared }], { value });

    expect(describeActionForm(form)).toMatchObject({
      invalidValues: [{ field: 'value', expected }],
      canExecute: false,
    });
  });

  it.each([
    ['a Number', { type: 'Number' }, 12],
    ['an Enum without options', { type: 'Enum' }, 'anything'],
    ['a reference by string', { type: 'String', reference: 'users.id' }, 'a|b'],
    ['a Json', { type: 'Json' }, { any: 'thing' }],
    ['a Date given as a Date', { type: 'Date' }, new Date('2026-12-08T10:00:00Z')],
    ['a Dateonly given as a Date', { type: 'Dateonly' }, new Date('2026-12-08')],
    ['a Time given as a Date', { type: 'Time' }, new Date('2026-12-08T10:00:00Z')],
    ['a list of Dates given as Dates', { type: ['Date'] }, [new Date('2026-12-08')]],
    ['a Date given as a string', { type: 'Date' }, '2026-12-08T10:00:00Z'],
  ])('should accept %s', async (_, declared, value) => {
    const form = await formWith([{ field: 'value', ...declared }], { value });

    expect(describeActionForm(form)).toMatchObject({ invalidValues: [], canExecute: true });
  });
});
