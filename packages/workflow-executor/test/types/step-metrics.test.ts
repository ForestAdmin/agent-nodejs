import { StepType } from '../../src/types/validated/step-definition';
import {
  KNOWN_AI_MODELS,
  OTHER_AI_MODEL,
  STEP_DURATION_BUCKETS_MS,
  StepMetricsSnapshotSchema,
} from '../../src/types/validated/step-metrics';

function buckets(): number[] {
  return new Array(STEP_DURATION_BUCKETS_MS.length + 1).fill(0).map((_, i) => (i === 0 ? 1 : 0));
}

function entry(overrides: Record<string, unknown> = {}) {
  return {
    stepType: StepType.UpdateRecord,
    status: 'error',
    errorKind: 'configuration',
    errorClass: 'StepTimeoutError',
    unexpected: false,
    count: 1,
    durationBuckets: buckets(),
    ...overrides,
  };
}

function snapshot(entryOverrides: Record<string, unknown> = {}, overrides = {}) {
  return {
    windowStart: '2026-12-10T10:00:00.000Z',
    windowEnd: '2026-12-10T10:01:00.000Z',
    executorVersion: '1.47.0',
    entries: [entry(entryOverrides)],
    overflow: { count: 0, durationBuckets: new Array(STEP_DURATION_BUCKETS_MS.length + 1).fill(0) },
    tokens: [],
    ...overrides,
  };
}

const accepts = (value: unknown) => StepMetricsSnapshotSchema.safeParse(value).success;

describe('StepMetricsSnapshotSchema', () => {
  it('accepts a snapshot holding only allowlisted values', () => {
    expect(accepts(snapshot())).toBe(true);
    expect(
      accepts(snapshot({ status: 'success', errorKind: undefined, errorClass: undefined })),
    ).toBe(true);
    expect(accepts(snapshot({ errorClass: 'Unexpected', unexpected: true }))).toBe(true);
    expect(accepts(snapshot({}, { executorVersion: '1.48.0-beta.3' }))).toBe(true);
  });

  describe('refuses any key outside the schema', () => {
    it.each(['collectionName', 'recordId', 'workflowName', 'errorMessage', 'userId'])(
      'on an entry: %s',
      key => {
        expect(accepts(snapshot({ [key]: 'customers' }))).toBe(false);
      },
    );

    it('on the snapshot itself', () => {
      expect(accepts(snapshot({}, { environment: 'production' }))).toBe(false);
    });
  });

  describe('refuses an error class that is not a Forest class name', () => {
    it.each([
      'Step Timeout Error',
      'StepTimeout2Error',
      'Customer 4242 not found',
      'TypeError: Cannot read properties of undefined',
      'stepTimeoutError',
      'StepTimeout',
      'Error',
      '',
    ])('%j', errorClass => {
      expect(accepts(snapshot({ errorClass }))).toBe(false);
    });
  });

  describe('accepts only the existing enums', () => {
    it.each([
      ['stepType', 'send-email'],
      ['status', 'failed'],
      ['errorKind', 'customer-data'],
    ])('refuses %s %j', (key, value) => {
      expect(accepts(snapshot({ [key]: value }))).toBe(false);
    });

    it.each(Object.values(StepType))('accepts step type %s', stepType => {
      expect(accepts(snapshot({ stepType }))).toBe(true);
    });

    it('accepts the awaiting-input status', () => {
      expect(accepts(snapshot({ status: 'awaiting-input' }))).toBe(true);
    });
  });

  it('refuses free text in the executor version or the window bounds', () => {
    expect(accepts(snapshot({}, { executorVersion: '1.47.0 acme-prod' }))).toBe(false);
    expect(accepts(snapshot({}, { windowStart: 'yesterday' }))).toBe(false);
  });

  it('refuses a histogram with the wrong number of buckets', () => {
    expect(accepts(snapshot({ durationBuckets: [1] }))).toBe(false);
  });

  it('refuses a non-positive count', () => {
    expect(accepts(snapshot({ count: 0 }))).toBe(false);
  });

  describe('overflow', () => {
    it('accepts an overflow holding samples', () => {
      expect(accepts(snapshot({}, { overflow: { count: 3, durationBuckets: buckets() } }))).toBe(
        true,
      );
    });

    it('refuses a snapshot without overflow', () => {
      const { overflow, ...withoutOverflow } = snapshot();

      expect(overflow.count).toBe(0);
      expect(accepts(withoutOverflow)).toBe(false);
    });

    it('refuses a key outside the schema', () => {
      expect(
        accepts(
          snapshot({}, { overflow: { count: 1, durationBuckets: buckets(), errorClass: 'X' } }),
        ),
      ).toBe(false);
    });

    it('refuses a negative count', () => {
      expect(accepts(snapshot({}, { overflow: { count: -1, durationBuckets: buckets() } }))).toBe(
        false,
      );
    });

    it('refuses a histogram with the wrong number of buckets', () => {
      expect(accepts(snapshot({}, { overflow: { count: 1, durationBuckets: [1] } }))).toBe(false);
    });
  });

  describe('tokens', () => {
    function tokenEntry(overrides: Record<string, unknown> = {}) {
      return {
        stepType: StepType.UpdateRecord,
        model: 'gpt-4.1',
        inputTokens: 1200,
        outputTokens: 80,
        cachedTokens: 1000,
        ...overrides,
      };
    }

    const withTokens = (overrides: Record<string, unknown> = {}) =>
      snapshot({}, { tokens: [tokenEntry(overrides)] });

    it.each([...KNOWN_AI_MODELS, OTHER_AI_MODEL])('accepts an entry for model %s', model => {
      expect(accepts(withTokens({ model }))).toBe(true);
    });

    it('accepts zero counts', () => {
      expect(accepts(withTokens({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 }))).toBe(true);
    });

    it('refuses a snapshot without tokens', () => {
      const { tokens, ...withoutTokens } = snapshot();

      expect(tokens).toEqual([]);
      expect(accepts(withoutTokens)).toBe(false);
    });

    it.each(['acme-prod-gpt4', 'gpt-4.1-2025-04-14', 'GPT-4.1', ''])(
      'refuses model %j, which is not on the known list',
      model => {
        expect(accepts(withTokens({ model }))).toBe(false);
      },
    );

    it.each(['prompt', 'completion', 'deploymentName', 'runId'])(
      'refuses a key outside the schema: %s',
      key => {
        expect(accepts(withTokens({ [key]: 'x' }))).toBe(false);
      },
    );

    it.each([
      ['inputTokens', -1],
      ['outputTokens', 1.5],
      ['cachedTokens', Number.NaN],
      ['inputTokens', '12'],
    ])('refuses %s %p', (key, value) => {
      expect(accepts(withTokens({ [key]: value }))).toBe(false);
    });

    it('refuses an unknown step type', () => {
      expect(accepts(withTokens({ stepType: 'send-email' }))).toBe(false);
    });
  });
});
