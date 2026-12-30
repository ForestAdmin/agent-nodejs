import type { Clock } from '../../src/executors/deterministic-condition-evaluator';
import type { ConditionOperator } from '../../src/types/validated/step-definition';

import evaluateOperator from '../../src/executors/deterministic-condition-evaluator';

// A fixed instant in a non-UTC zone: 2026-09-04 12:30 in Paris (UTC+2 in September), so any
// operator that silently read the machine's clock or UTC's day would give itself away.
const CLOCK: Clock = { now: new Date('2026-09-04T10:30:00Z'), timezone: 'Europe/Paris' };

function ev(operator: ConditionOperator, actual: unknown, expected?: unknown, clock = CLOCK) {
  return evaluateOperator(operator, actual, expected, clock);
}

describe('evaluateOperator', () => {
  describe('null / missing actual value (never an error)', () => {
    it.each([
      'equal',
      'not_equal',
      'greater_than',
      'less_than',
      'in',
      'includes_all',
      'contains',
      'not_contains',
      'starts_with',
      'ends_with',
      'i_contains',
      'before',
      'after',
      'past',
      'future',
      'today',
      'yesterday',
      'previous_x_days',
      'previous_x_days_to_date',
      'before_x_hours_ago',
      'after_x_hours_ago',
    ] as const)('returns null (not evaluable) for %s on a null actual', operator => {
      expect(ev(operator, null, 'anything')).toBeNull();
      expect(ev(operator, undefined, 'anything')).toBeNull();
    });
  });

  describe('equal', () => {
    it('matches identical scalars', () => {
      expect(ev('equal', 'active', 'active')).toBe(true);
      expect(ev('equal', 5, 5)).toBe(true);
      expect(ev('equal', false, false)).toBe(true);
    });

    it('rejects different scalars', () => {
      expect(ev('equal', 'active', 'inactive')).toBe(false);
    });

    it('rejects a type mismatch', () => {
      expect(ev('equal', true, 'true')).toBe(false);
      expect(ev('equal', 'abc', 100)).toBe(false);
    });

    it('matches ISO dates by timestamp, not by string', () => {
      expect(ev('equal', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z')).toBe(true);
      expect(ev('equal', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')).toBe(false);
    });

    it('matches arrays elementwise in order', () => {
      expect(ev('equal', [1, 2], [1, 2])).toBe(true);
      expect(ev('equal', [1, 2], [2, 1])).toBe(false);
      expect(ev('equal', [1, 2], [1, 2, 3])).toBe(false);
    });

    it('rejects an array compared to a scalar', () => {
      expect(ev('equal', [1], 1)).toBe(false);
    });
  });

  describe('not_equal', () => {
    it('matches different values', () => {
      expect(ev('not_equal', 'active', 'inactive')).toBe(true);
      expect(ev('not_equal', 5, 6)).toBe(true);
    });

    it('rejects identical values', () => {
      expect(ev('not_equal', 'active', 'active')).toBe(false);
      expect(ev('not_equal', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z')).toBe(false);
    });

    it('is not satisfied by a type mismatch, like every other operator', () => {
      expect(ev('not_equal', true, 'true')).toBe(false);
      expect(ev('not_equal', 5, 'abc')).toBe(false);
      expect(ev('not_equal', ['a'], 'a')).toBe(false);
    });
  });

  describe('numeric strings (decimal/bigint columns come back as strings)', () => {
    it('compares a numeric string against a number', () => {
      expect(ev('greater_than', '150.00', 100)).toBe(true);
      expect(ev('greater_than', '50.00', 100)).toBe(false);
      expect(ev('less_than', 100, '150.00')).toBe(true);
      expect(ev('greater_than', '100', 99)).toBe(true);
      expect(ev('less_than', '-3', 0)).toBe(true);
    });

    it('equates a numeric string with a number', () => {
      expect(ev('equal', '42', 42)).toBe(true);
      expect(ev('equal', 42, '42.0')).toBe(true);
      expect(ev('not_equal', '42', 42)).toBe(false);
      expect(ev('in', '150.00', [100, 150])).toBe(true);
    });

    it('leaves a non-numeric string uncoerced', () => {
      expect(ev('greater_than', 'abc', 100)).toBe(false);
      expect(ev('greater_than', '12abc', 100)).toBe(false);
      expect(ev('equal', '', 0)).toBe(false);
    });

    it('does not coerce when neither side is a number', () => {
      expect(ev('greater_than', '5', '3')).toBe(false);
    });
  });

  describe('present', () => {
    it('matches non-empty values', () => {
      expect(ev('present', 'a', undefined)).toBe(true);
      expect(ev('present', 0, undefined)).toBe(true);
      expect(ev('present', false, undefined)).toBe(true);
      expect(ev('present', [1], undefined)).toBe(true);
    });

    it('rejects null, undefined, empty string and empty array', () => {
      expect(ev('present', null, undefined)).toBe(false);
      expect(ev('present', undefined, undefined)).toBe(false);
      expect(ev('present', '', undefined)).toBe(false);
      expect(ev('present', [], undefined)).toBe(false);
    });
  });

  describe('blank', () => {
    it('matches null, undefined, empty string and empty array', () => {
      expect(ev('blank', null, undefined)).toBe(true);
      expect(ev('blank', undefined, undefined)).toBe(true);
      expect(ev('blank', '', undefined)).toBe(true);
      expect(ev('blank', [], undefined)).toBe(true);
    });

    it('rejects non-empty values including falsy ones', () => {
      expect(ev('blank', 'a', undefined)).toBe(false);
      expect(ev('blank', 0, undefined)).toBe(false);
      expect(ev('blank', false, undefined)).toBe(false);
    });
  });

  describe('numeric comparisons', () => {
    it('greater_than compares numbers', () => {
      expect(ev('greater_than', 5, 3)).toBe(true);
      expect(ev('greater_than', 3, 5)).toBe(false);
      expect(ev('greater_than', 5, 5)).toBe(false);
    });

    it('less_than compares numbers', () => {
      expect(ev('less_than', 3, 5)).toBe(true);
      expect(ev('less_than', 5, 3)).toBe(false);
      expect(ev('less_than', 5, 5)).toBe(false);
    });

    it('is not met on a type mismatch or non-comparable operands', () => {
      expect(ev('greater_than', 'abc', 'abd')).toBe(false);
      expect(ev('greater_than', true, 3)).toBe(false);
      expect(ev('less_than', Number.NaN, 5)).toBe(false);
    });
  });

  describe('times of day (Time columns)', () => {
    // The builder offers "is greater than" on a Time column, so an unordered time of day would
    // route every record to the fallback with nothing in the trace to explain it.
    it('orders a time of day', () => {
      expect(ev('greater_than', '08:30:00', '07:00:00')).toBe(true);
      expect(ev('greater_than', '08:30:00', '09:00:00')).toBe(false);
      expect(ev('less_than', '08:30:00', '09:00:00')).toBe(true);
      expect(ev('less_than', '23:59:59', '00:00:00')).toBe(false);
    });

    // The builder's time widget writes "08:30" while the column holds "08:30:00": without the
    // seconds filled in, "is" on a Time column could never be met from the editor.
    it('fills in the seconds rather than parsing, so 08:30 and 08:30:00 are one instant', () => {
      expect(ev('equal', '08:30:00', '08:30')).toBe(true);
      expect(ev('not_equal', '08:30:00', '08:30')).toBe(false);
      expect(ev('in', '08:30:00', ['07:00', '08:30'])).toBe(true);
      expect(ev('greater_than', '08:30', '08:30:00')).toBe(false);
      expect(ev('less_than', '08:30', '08:30:00')).toBe(false);
      expect(ev('greater_than', '08:31', '08:30:59')).toBe(true);
    });

    // Text comparison would order "08:30:00.10" before "08:30:00.1", the same instant written twice.
    it('reads the fraction of a second as a value, not as text', () => {
      expect(ev('less_than', '08:30:00.1', '08:30:00.10')).toBe(false);
      expect(ev('greater_than', '08:30:00.1', '08:30:00.10')).toBe(false);
      expect(ev('equal', '08:30:00.1', '08:30:00.100')).toBe(true);
      expect(ev('less_than', '08:30:00.09', '08:30:00.1')).toBe(true);
      expect(ev('greater_than', '08:30:00.2', '08:30:00.19')).toBe(true);
    });

    // Postgres's `time` keeps microseconds, so a fraction below a millisecond is a real distinct
    // value; rounding to milliseconds collapsed it onto the second and carried .9999 past it.
    it('keeps a fraction below a millisecond apart', () => {
      expect(ev('equal', '08:30:00.0001', '08:30:00')).toBe(false);
      expect(ev('greater_than', '08:30:00.0001', '08:30:00')).toBe(true);
      expect(ev('less_than', '08:30:00.9999', '08:30:01')).toBe(true);
      expect(ev('equal', '08:30:00.9999', '08:30:01')).toBe(false);
      expect(ev('equal', '08:30:00.000001', '08:30:00')).toBe(false);
    });

    // Postgres accepts and returns 24:00:00 for the end of a day, and the list view filter orders
    // it above every other time; refusing it here left such a column matching no operator at all.
    it('reads 24:00:00 as the end of the day, the way Postgres stores it', () => {
      expect(ev('greater_than', '24:00:00', '08:00:00')).toBe(true);
      expect(ev('less_than', '24:00:00', '08:00:00')).toBe(false);
      expect(ev('equal', '24:00:00', '24:00')).toBe(true);
      expect(ev('greater_than', '24:00:00.001', '08:00:00')).toBe(false);
    });

    it('is not met on a time nobody can be at', () => {
      expect(ev('greater_than', '25:00:00', '08:00:00')).toBe(false);
      expect(ev('greater_than', '08:70:00', '08:00:00')).toBe(false);
      expect(ev('greater_than', '08:30:70', '08:00:00')).toBe(false);
    });

    it('is not met against something that is not a time of day', () => {
      expect(ev('greater_than', '08:30:00', 7)).toBe(false);
      expect(ev('greater_than', '08:30:00', 'morning')).toBe(false);
      expect(ev('greater_than', '2026-09-04T08:30:00Z', '07:00:00')).toBe(false);
    });
  });

  describe('date comparisons', () => {
    it('compares ISO strings as timestamps when both sides parse', () => {
      expect(ev('greater_than', '2026-02-01', '2026-01-01')).toBe(true);
      expect(ev('less_than', '2026-01-01T10:00:00Z', '2026-01-01T12:00:00Z')).toBe(true);
      expect(ev('greater_than', '2026-01-02T00:00:00Z', '2026-01-01')).toBe(true);
      expect(ev('less_than', '2026-01-02', '2026-01-01')).toBe(false);
    });

    it('is not met when one side does not parse as an ISO date', () => {
      expect(ev('greater_than', '2026-02-01', 'not a date')).toBe(false);
      expect(ev('less_than', 'not a date', '2026-02-01')).toBe(false);
    });

    it('treats an impossible calendar date as not a date instead of rolling it over', () => {
      expect(ev('equal', '2026-03-02', '2026-02-30')).toBe(false);
      expect(ev('equal', '2026-05-01', '2026-04-31')).toBe(false);
      expect(ev('equal', '2025-03-01', '2025-02-29')).toBe(false);
      expect(ev('greater_than', '2026-02-30', '2026-01-01')).toBe(false);
      expect(ev('less_than', '2026-01-01', '2026-02-30')).toBe(false);
      expect(ev('in', '2026-03-02', ['2026-02-30'])).toBe(false);
    });

    it('still accepts a leap day that exists', () => {
      expect(ev('equal', '2024-02-29', '2024-02-29T00:00:00.000Z')).toBe(true);
    });

    describe('on a host whose timezone is not UTC', () => {
      const originalTz = process.env.TZ;

      beforeAll(() => {
        process.env.TZ = 'Pacific/Kiritimati';
      });

      afterAll(() => {
        process.env.TZ = originalTz;
      });

      it('reads a datetime without an offset as UTC, not as host-local time', () => {
        expect(ev('equal', '2026-01-01T10:00:00', '2026-01-01T10:00:00Z')).toBe(true);
        expect(ev('greater_than', '2026-01-01T12:00:00', '2026-01-01T11:00:00Z')).toBe(true);
        expect(ev('less_than', '2026-01-01T10:00:00', '2026-01-01T11:00:00+00:00')).toBe(true);
      });

      // Date.parse falls back to a host-local legacy parser on the SQL form, which only a non-UTC
      // host tells apart from the pinning.
      it('reads the SQL datetime forms Postgres emits', () => {
        expect(ev('equal', '2026-09-04 08:00:00', '2026-09-04T08:00:00Z')).toBe(true);
        expect(ev('equal', '2026-09-04 08:00:00+02', '2026-09-04T06:00:00Z')).toBe(true);
        expect(ev('equal', '2026-09-04 08:00:00 +02:00', '2026-09-04T06:00:00Z')).toBe(true);
        expect(ev('equal', '2026-09-04 08:00:00.123', '2026-09-04T08:00:00.123Z')).toBe(true);
      });
    });
  });

  // A bigint column comes back as a string while its threshold is a JSON number, so Number() would
  // round the column and let it satisfy a condition the data does not meet. Reported by Macroscope
  // on PR #1837.
  describe('whole numbers beyond 2^53', () => {
    const justAbove = '9007199254740993';
    const twoPow53 = 9007199254740992;

    it('does not read a bigint string as equal to the number it rounds to', () => {
      expect(ev('equal', justAbove, twoPow53)).toBe(false);
      expect(ev('not_equal', justAbove, twoPow53)).toBe(true);
    });

    it('orders a bigint string against a threshold it exceeds by one', () => {
      expect(ev('greater_than', justAbove, twoPow53)).toBe(true);
      expect(ev('less_than', justAbove, twoPow53)).toBe(false);
    });

    it('excludes it from a list it rounds into', () => {
      expect(ev('in', justAbove, [twoPow53])).toBe(false);
    });

    // Decimals have no BigInt to be read as, so they keep the Number path.
    it('leaves decimals on the number path', () => {
      expect(ev('equal', '150.00', 150)).toBe(true);
      expect(ev('greater_than', '150.50', 150)).toBe(true);
      expect(ev('equal', 1.5, 1.5)).toBe(true);
    });

    it('still compares ordinary whole numbers', () => {
      expect(ev('equal', '150', 150)).toBe(true);
      expect(ev('greater_than', 150, 100)).toBe(true);
      expect(ev('less_than', '-20', 0)).toBe(true);
    });
  });

  describe('in', () => {
    it('matches when the value is in the list', () => {
      expect(ev('in', 'b', ['a', 'b'])).toBe(true);
      expect(ev('in', 2, [1, 2, 3])).toBe(true);
      expect(ev('in', '2026-01-01T00:00:00Z', ['2026-01-01T00:00:00.000Z'])).toBe(true);
    });

    it('rejects when the value is not in the list', () => {
      expect(ev('in', 'c', ['a', 'b'])).toBe(false);
      expect(ev('in', 2, ['3'])).toBe(false);
    });

    it('is not met when the expected value is not an array', () => {
      expect(ev('in', 'a', 'a')).toBe(false);
    });

    it('is not met when no member of the list is comparable to the value', () => {
      expect(ev('in', true, ['true'])).toBe(false);
    });
  });

  describe('not_in', () => {
    it('is met when the value is comparable to the members and absent from them', () => {
      expect(ev('not_in', 'closed', ['active', 'pending'])).toBe(true);
      expect(ev('not_in', 'active', ['active', 'pending'])).toBe(false);
      expect(ev('not_in', 50, [150, 250])).toBe(true);
      expect(ev('not_in', '150', [150, 250])).toBe(false);
    });

    // The whole reason membership is tri-state: "not a member" must not be claimed about a
    // comparison that never happened, or a broken config would satisfy the negated operator.
    it('is not met when the value cannot be compared to the members', () => {
      expect(ev('not_in', 150, ['active', 'pending'])).toBe(false);
      expect(ev('not_in', 'active', [150, 250])).toBe(false);
      expect(ev('not_in', 'active', 'active')).toBe(false);
    });

    // An empty list compares nothing and mismatches nothing, so nothing is a member of it.
    it('is met against an empty list', () => {
      expect(ev('not_in', 'active', [])).toBe(true);
      expect(ev('in', 'active', [])).toBe(false);
    });
  });

  describe('contains', () => {
    it('matches a substring on strings', () => {
      expect(ev('contains', 'hello world', 'world')).toBe(true);
      expect(ev('contains', 'hello', 'world')).toBe(false);
    });

    it('is not met on anything but two strings (contract: String fields only)', () => {
      expect(ev('contains', ['a', 'b'], 'b')).toBe(false);
      expect(ev('contains', 5, '5')).toBe(false);
      expect(ev('contains', 'abc', 5)).toBe(false);
    });
  });

  describe('not_contains', () => {
    it('matches when the substring is absent', () => {
      expect(ev('not_contains', 'hello', 'world')).toBe(true);
      expect(ev('not_contains', 'hello world', 'world')).toBe(false);
    });

    it('is not met (never satisfied by mismatch) on anything but two strings', () => {
      expect(ev('not_contains', ['a'], 'b')).toBe(false);
      expect(ev('not_contains', 5, '5')).toBe(false);
      expect(ev('not_contains', 'abc', 5)).toBe(false);
    });
  });

  describe('string operators', () => {
    it('starts_with and ends_with are case sensitive', () => {
      expect(ev('starts_with', 'active', 'act')).toBe(true);
      expect(ev('starts_with', 'active', 'Act')).toBe(false);
      expect(ev('ends_with', 'active', 'ive')).toBe(true);
      expect(ev('ends_with', 'active', 'IVE')).toBe(false);
    });

    // What Postgres ILIKE does, measured on an en_US.utf8 database: 'É' ILIKE '%é%' holds,
    // 'é' ILIKE '%e%' does not. Case is folded, accents are letters of their own.
    it('i_contains folds case but keeps accents, like Postgres ILIKE', () => {
      expect(ev('i_contains', 'ACTIVE', 'act')).toBe(true);
      expect(ev('i_contains', 'active', 'ACT')).toBe(true);
      expect(ev('i_contains', 'É', 'é')).toBe(true);
      expect(ev('i_contains', 'é', 'e')).toBe(false);
    });

    it('never coerces a non-string into text', () => {
      expect(ev('starts_with', 150, '15')).toBe(false);
      expect(ev('i_contains', 'abc', 1)).toBe(false);
    });
  });

  describe('includes_all', () => {
    it('matches when every wanted value is a member', () => {
      expect(ev('includes_all', ['a', 'b', 'c'], ['a', 'c'])).toBe(true);
      expect(ev('includes_all', ['a', 'b'], 'a')).toBe(true);
    });

    it('rejects when one wanted value is missing, or the actual is not a list', () => {
      expect(ev('includes_all', ['a'], ['a', 'b'])).toBe(false);
      expect(ev('includes_all', 'a', ['a'])).toBe(false);
    });

    // every() on an empty list is vacuously true, which would make a blank widget match every
    // record instead of none.
    it('is not met on an empty wanted list', () => {
      expect(ev('includes_all', ['a'], [])).toBe(false);
    });
  });

  describe('includes / not_includes / includes_any', () => {
    it.each([
      ['includes', ['a', 'b'], 'a', true],
      ['includes', ['a', 'b'], 'c', false],
      ['not_includes', ['a', 'b'], 'c', true],
      ['not_includes', ['a', 'b'], 'a', false],
      ['includes_any', ['a', 'b'], ['c', 'b'], true],
      ['includes_any', ['a', 'b'], ['c', 'd'], false],
      ['includes_any', ['a', 'b'], [], false],
    ] as const)('evaluates %s on %j against %j as %s', (operator, actual, expected, met) => {
      expect(ev(operator, actual, expected)).toBe(met);
    });

    it.each(['includes', 'not_includes', 'includes_any'] as const)(
      'is not met with %s when the actual is not a list',
      operator => {
        expect(ev(operator, 'a', operator === 'includes_any' ? ['b'] : 'b')).toBe(false);
      },
    );
  });

  describe('before / after', () => {
    it('orders two instants strictly', () => {
      expect(ev('before', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')).toBe(true);
      expect(ev('after', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')).toBe(false);
      expect(ev('before', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')).toBe(false);
      expect(ev('after', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')).toBe(false);
    });

    it('orders two calendar dates', () => {
      expect(ev('before', '2026-03-01', '2026-03-02')).toBe(true);
      expect(ev('after', '2026-03-01', '2026-03-02')).toBe(false);
    });

    // Honolulu is UTC-10: its 1 March starts at 10:00Z, so a calendar date read as UTC midnight
    // would sit before that instant instead of after it.
    it('reads a calendar date in the clock timezone when compared to an instant', () => {
      const honolulu: Clock = {
        now: new Date('2026-09-04T05:00:00Z'),
        timezone: 'Pacific/Honolulu',
      };

      expect(ev('after', '2026-03-01', '2026-03-01T05:00:00Z', honolulu)).toBe(true);
      expect(ev('before', '2026-03-01', '2026-03-01T05:00:00Z', honolulu)).toBe(false);
    });

    it('is not met on a non-date or an impossible date', () => {
      expect(ev('before', 'soon', '2026-06-01T00:00:00Z')).toBe(false);
      expect(ev('before', '2026-02-30', '2026-06-01T00:00:00Z')).toBe(false);
    });
  });

  describe('past / future (relative to the clock)', () => {
    it('compares against the injected instant, not the machine clock', () => {
      expect(ev('past', '2026-09-04T10:00:00Z')).toBe(true);
      expect(ev('past', '2026-09-04T11:00:00Z')).toBe(false);
      expect(ev('future', '2026-09-04T11:00:00Z')).toBe(true);
      expect(ev('future', '2026-09-04T10:00:00Z')).toBe(false);
    });

    it('is neither past nor future at the exact instant', () => {
      expect(ev('past', '2026-09-04T10:30:00Z')).toBe(false);
      expect(ev('future', '2026-09-04T10:30:00Z')).toBe(false);
    });
  });

  describe('before_x_hours_ago / after_x_hours_ago', () => {
    it('measures from the injected instant', () => {
      expect(ev('before_x_hours_ago', '2026-09-04T08:00:00Z', 2)).toBe(true);
      expect(ev('before_x_hours_ago', '2026-09-04T09:00:00Z', 2)).toBe(false);
      expect(ev('after_x_hours_ago', '2026-09-04T09:00:00Z', 2)).toBe(true);
      expect(ev('after_x_hours_ago', '2026-09-04T08:00:00Z', 2)).toBe(false);
    });

    it('accepts zero and fractional hours, like the list filter widget', () => {
      expect(ev('before_x_hours_ago', '2026-09-04T10:00:00Z', 0)).toBe(true);
      expect(ev('before_x_hours_ago', '2026-09-04T11:00:00Z', 0)).toBe(false);
      expect(ev('before_x_hours_ago', '2026-09-04T08:59:00Z', 1.5)).toBe(true);
      expect(ev('before_x_hours_ago', '2026-09-04T09:01:00Z', 1.5)).toBe(false);
    });

    it('is not met on a count that is not a non-negative number', () => {
      expect(ev('before_x_hours_ago', '2026-09-04T08:00:00Z', -1)).toBe(false);
      expect(ev('before_x_hours_ago', '2026-09-04T08:00:00Z', 'two')).toBe(false);
    });
  });

  describe('day windows (today, yesterday, previous_x_days)', () => {
    // Paris is UTC+2 here: its 4 September runs from 2026-09-03T22:00Z to 2026-09-04T22:00Z.
    it('reads "today" in the clock timezone, not in UTC', () => {
      expect(ev('today', '2026-09-03T23:00:00Z')).toBe(true);
      expect(ev('today', '2026-09-03T21:00:00Z')).toBe(false);
      expect(ev('today', '2026-09-04T21:59:59Z')).toBe(true);
      expect(ev('today', '2026-09-04T22:00:00Z')).toBe(false);
    });

    it('reads "yesterday" as the previous project day', () => {
      expect(ev('yesterday', '2026-09-03T21:00:00Z')).toBe(true);
      expect(ev('yesterday', '2026-09-03T23:00:00Z')).toBe(false);
    });

    // The toolkit's transforms emit GreaterThan for a datetime and GreaterThanOrEqual for a
    // calendar date: a record stamped exactly at midnight is "today" in a list filter only when
    // the column is a Dateonly, and the Decision must not say otherwise.
    it('treats the very start of the window like the list filter does', () => {
      expect(ev('today', '2026-09-03T22:00:00Z')).toBe(false);
      expect(ev('today', '2026-09-03T22:00:00.001Z')).toBe(true);
      expect(ev('today', '2026-09-04')).toBe(true);
      expect(ev('yesterday', '2026-09-03')).toBe(true);
    });

    // Paris switched to summer time on 2026-03-29 at 02:00: that day is 23 hours long, and a
    // window built from wall-clock arithmetic instead of zone-aware startOf would drift by an hour.
    it('keeps the day bounds right across a DST change', () => {
      const afterSwitch: Clock = {
        now: new Date('2026-03-30T08:00:00Z'),
        timezone: 'Europe/Paris',
      };

      expect(ev('yesterday', '2026-03-28T23:00:01Z', undefined, afterSwitch)).toBe(true);
      expect(ev('yesterday', '2026-03-28T22:59:59Z', undefined, afterSwitch)).toBe(false);
      expect(ev('yesterday', '2026-03-29T21:59:59Z', undefined, afterSwitch)).toBe(true);
      expect(ev('yesterday', '2026-03-29T22:00:00Z', undefined, afterSwitch)).toBe(false);

      const onSwitchDay: Clock = {
        now: new Date('2026-03-29T12:00:00Z'),
        timezone: 'Europe/Paris',
      };
      expect(ev('today', '2026-03-29T21:59:59Z', undefined, onSwitchDay)).toBe(true);
      expect(ev('today', '2026-03-29T22:00:00Z', undefined, onSwitchDay)).toBe(false);
      expect(ev('today', '2026-03-29T22:30:00Z', undefined, onSwitchDay)).toBe(false);
    });

    it('previous_x_days excludes today, previous_x_days_to_date includes it up to the instant', () => {
      expect(ev('previous_x_days', '2026-09-01T12:00:00Z', 7)).toBe(true);
      expect(ev('previous_x_days', '2026-09-04T09:00:00Z', 7)).toBe(false);
      expect(ev('previous_x_days', '2026-08-27T22:00:01Z', 7)).toBe(true);
      expect(ev('previous_x_days', '2026-08-27T21:59:59Z', 7)).toBe(false);
      expect(ev('previous_x_days_to_date', '2026-09-04T09:00:00Z', 7)).toBe(true);
      expect(ev('previous_x_days_to_date', '2026-09-04T11:00:00Z', 7)).toBe(false);
    });

    it('is not met on a count that is not a positive whole number', () => {
      expect(ev('previous_x_days', '2026-09-01T12:00:00Z', 0)).toBe(false);
      expect(ev('previous_x_days', '2026-09-03T06:00:00Z', 1.5)).toBe(false);
      expect(ev('previous_x_days', '2026-09-01T12:00:00Z', 'seven')).toBe(false);
    });

    // Whole calendar periods, and the current one up to the clock. The clock is Friday 4 September
    // 2026, 12:30 in Paris: that week starts Monday 31 August, the quarter on 1 July.
    it('reads the previous calendar period, end excluded', () => {
      expect(ev('previous_week', '2026-08-28T12:00:00Z')).toBe(true);
      expect(ev('previous_week', '2026-08-31T12:00:00Z')).toBe(false);
      expect(ev('previous_month', '2026-08-15T12:00:00Z')).toBe(true);
      expect(ev('previous_month', '2026-09-01T12:00:00Z')).toBe(false);
      expect(ev('previous_quarter', '2026-05-15T12:00:00Z')).toBe(true);
      expect(ev('previous_quarter', '2026-07-01T12:00:00Z')).toBe(false);
      expect(ev('previous_year', '2025-06-15T12:00:00Z')).toBe(true);
      expect(ev('previous_year', '2026-01-01T12:00:00Z')).toBe(false);
    });

    it('reads the current calendar period up to the clock, not past it', () => {
      expect(ev('previous_week_to_date', '2026-08-31T12:00:00Z')).toBe(true);
      expect(ev('previous_week_to_date', '2026-08-30T12:00:00Z')).toBe(false);
      expect(ev('previous_week_to_date', '2026-09-04T11:00:00Z')).toBe(false);
      expect(ev('previous_month_to_date', '2026-09-02T12:00:00Z')).toBe(true);
      expect(ev('previous_month_to_date', '2026-08-31T12:00:00Z')).toBe(false);
      expect(ev('previous_quarter_to_date', '2026-07-01T12:00:00Z')).toBe(true);
      expect(ev('previous_quarter_to_date', '2026-06-30T12:00:00Z')).toBe(false);
      expect(ev('previous_year_to_date', '2026-02-01T12:00:00Z')).toBe(true);
      expect(ev('previous_year_to_date', '2025-12-31T12:00:00Z')).toBe(false);
    });

    // Monday, like the toolkit: a Sunday belongs to the week that started six days earlier.
    it('starts a week on Monday', () => {
      expect(ev('previous_week', '2026-08-30T12:00:00Z')).toBe(true);
      expect(ev('previous_week_to_date', '2026-08-31T00:00:01Z')).toBe(true);
    });

    it('reads a calendar date in a period window too', () => {
      expect(ev('previous_month', '2026-08-15')).toBe(true);
      expect(ev('previous_month', '2026-09-01')).toBe(false);
      expect(ev('previous_month_to_date', '2026-09-01')).toBe(true);
    });

    // A calendar date has no instant: read as UTC midnight it would fall before Honolulu's day
    // even started, and the record's own "today" would be counted as yesterday.
    it('reads a calendar date in the clock timezone', () => {
      const honolulu: Clock = {
        now: new Date('2026-09-04T05:00:00Z'),
        timezone: 'Pacific/Honolulu',
      };

      expect(ev('today', '2026-09-03', undefined, honolulu)).toBe(true);
      expect(ev('today', '2026-09-04', undefined, honolulu)).toBe(false);
      expect(ev('yesterday', '2026-09-02', undefined, honolulu)).toBe(true);
    });

    it('is not met on a value that is not a date', () => {
      expect(ev('today', 'now')).toBe(false);
      expect(ev('today', 150)).toBe(false);
    });

    // The list filter compares a Dateonly column to the bound's calendar date, so a record dated
    // today is neither "in the past" nor "before 2 hours ago" nor within the days to date.
    it('reads a mid-day bound at the start of its day for a calendar date, like the list filter', () => {
      expect(ev('past', '2026-09-04')).toBe(false);
      expect(ev('past', '2026-09-03')).toBe(true);
      expect(ev('future', '2026-09-04')).toBe(false);
      expect(ev('future', '2026-09-05')).toBe(true);
      expect(ev('before_x_hours_ago', '2026-09-04', 2)).toBe(false);
      expect(ev('before_x_hours_ago', '2026-09-03', 2)).toBe(true);
      expect(ev('previous_x_days_to_date', '2026-09-04', 7)).toBe(false);
      expect(ev('previous_x_days_to_date', '2026-09-03', 7)).toBe(true);
      expect(ev('previous_x_days_to_date', '2026-09-04T09:00:00Z', 7)).toBe(true);
    });
  });
});
