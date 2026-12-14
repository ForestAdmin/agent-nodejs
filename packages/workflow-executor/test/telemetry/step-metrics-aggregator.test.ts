import type { StepSample, TokenUsageSample } from '../../src/telemetry/step-metrics-aggregator';

import StepMetricsAggregator, {
  MAX_DISTINCT_KEYS,
} from '../../src/telemetry/step-metrics-aggregator';
import { StepType } from '../../src/types/validated/step-definition';
import {
  OTHER_AI_MODEL,
  STEP_DURATION_BUCKETS_MS,
  StepMetricsSnapshotSchema,
} from '../../src/types/validated/step-metrics';
import { ErrorKindSchema, RecordStepStatusSchema } from '../../src/types/validated/step-outcome';

const BUCKET_COUNT = STEP_DURATION_BUCKETS_MS.length + 1;
const LAST_BUCKET = BUCKET_COUNT - 1;

function bucketsWith(counts: Record<number, number>): number[] {
  return Array.from({ length: BUCKET_COUNT }, (_, i) => counts[i] ?? 0);
}

function sample(overrides: Partial<StepSample> = {}): StepSample {
  return {
    stepType: StepType.UpdateRecord,
    status: 'error',
    errorKind: 'configuration',
    errorClass: 'StepTimeoutError',
    unexpected: false,
    durationMs: 5,
    runId: '1',
    ...overrides,
  };
}

const DISTINCT_KEYS = Object.values(StepType).flatMap(stepType =>
  RecordStepStatusSchema.options.flatMap(status =>
    ErrorKindSchema.options.flatMap(errorKind =>
      [false, true].map(unexpected => ({ stepType, status, errorKind, unexpected })),
    ),
  ),
);

function distinctSample(index: number, overrides: Partial<StepSample> = {}): StepSample {
  return sample({ ...DISTINCT_KEYS[index], ...overrides });
}

function setup(start = '2026-12-10T10:00:00.000Z') {
  let current = new Date(start);
  const aggregator = new StepMetricsAggregator({
    executorVersion: '1.47.0',
    now: () => current,
  });

  return {
    aggregator,
    advanceTo: (iso: string) => {
      current = new Date(iso);
    },
  };
}

describe('StepMetricsAggregator', () => {
  it('adds up two samples with the same key in one entry', () => {
    const { aggregator } = setup();

    aggregator.record(sample({ durationMs: 5 }));
    aggregator.record(sample({ durationMs: 70 }));

    expect(aggregator.takeSnapshot().entries).toEqual([
      {
        stepType: StepType.UpdateRecord,
        status: 'error',
        errorKind: 'configuration',
        errorClass: 'StepTimeoutError',
        unexpected: false,
        count: 2,
        durationBuckets: bucketsWith({ 0: 1, 2: 1 }),
        runIds: ['1'],
      },
    ]);
  });

  it('keeps samples differing on any key field in separate entries', () => {
    const { aggregator } = setup();

    aggregator.record(sample());
    aggregator.record(sample({ stepType: StepType.Condition }));
    aggregator.record(sample({ status: 'awaiting-input' }));
    aggregator.record(sample({ errorKind: 'system' }));
    aggregator.record(sample({ errorClass: 'Unexpected' }));
    aggregator.record(sample({ unexpected: true }));

    const { entries } = aggregator.takeSnapshot();

    expect(entries).toHaveLength(6);
    expect(entries.every(e => e.count === 1)).toBe(true);
  });

  it('leaves out errorKind and errorClass on a success', () => {
    const { aggregator } = setup();

    aggregator.record({
      stepType: StepType.ReadRecord,
      status: 'success',
      unexpected: false,
      durationMs: 120,
      runId: '1',
    });

    expect(aggregator.takeSnapshot().entries).toEqual([
      {
        stepType: StepType.ReadRecord,
        status: 'success',
        unexpected: false,
        count: 1,
        durationBuckets: bucketsWith({ 3: 1 }),
      },
    ]);
  });

  it.each(['Customer 4242 not found', 'SequelizeDatabaseError', 'CustomerAliceSmithError'])(
    'names an error class that is not an executor error class Unexpected: %j',
    errorClass => {
      const { aggregator } = setup();

      aggregator.record(sample({ errorClass }));

      expect(aggregator.takeSnapshot().entries).toEqual([
        expect.objectContaining({ errorClass: 'Unexpected', count: 1 }),
      ]);
    },
  );

  it.each(['StepTimeoutError', 'RecordNotFoundError', 'PinnedArgNotFoundError', 'Unexpected'])(
    'keeps an executor error class name: %j',
    errorClass => {
      const { aggregator } = setup();

      aggregator.record(sample({ errorClass }));

      expect(aggregator.takeSnapshot().entries).toEqual([
        expect.objectContaining({ errorClass, count: 1 }),
      ]);
    },
  );

  describe('window', () => {
    it('spans from construction to the snapshot, with the executor version', () => {
      const { aggregator, advanceTo } = setup('2026-12-10T10:00:00.000Z');

      advanceTo('2026-12-10T10:01:00.000Z');

      expect(aggregator.takeSnapshot()).toEqual({
        windowStart: '2026-12-10T10:00:00.000Z',
        windowEnd: '2026-12-10T10:01:00.000Z',
        executorVersion: '1.47.0',
        entries: [],
        overflow: { count: 0, durationBuckets: bucketsWith({}) },
        tokens: [],
      });
    });

    it('starts a new window on each snapshot', () => {
      const { aggregator, advanceTo } = setup('2026-12-10T10:00:00.000Z');

      aggregator.record(sample());
      advanceTo('2026-12-10T10:01:00.000Z');
      aggregator.takeSnapshot();
      advanceTo('2026-12-10T10:02:00.000Z');

      expect(aggregator.takeSnapshot()).toEqual({
        windowStart: '2026-12-10T10:01:00.000Z',
        windowEnd: '2026-12-10T10:02:00.000Z',
        executorVersion: '1.47.0',
        entries: [],
        overflow: { count: 0, durationBuckets: bucketsWith({}) },
        tokens: [],
      });
    });
  });

  describe('distinct key cap', () => {
    function fillToCap(aggregator: StepMetricsAggregator) {
      for (let i = 0; i < MAX_DISTINCT_KEYS; i += 1) {
        aggregator.record(distinctSample(i));
      }
    }

    it('caps entries at 200', () => {
      expect(MAX_DISTINCT_KEYS).toBe(200);
    });

    it('folds keys beyond the cap into overflow, losing no sample from the totals', () => {
      const { aggregator } = setup();

      fillToCap(aggregator);
      aggregator.record(distinctSample(MAX_DISTINCT_KEYS, { durationMs: 5 }));
      aggregator.record(distinctSample(MAX_DISTINCT_KEYS + 1, { durationMs: 90000 }));
      aggregator.record(distinctSample(MAX_DISTINCT_KEYS, { durationMs: 5 }));

      const snapshot = aggregator.takeSnapshot();
      const total = snapshot.entries.reduce((sum, e) => sum + e.count, 0) + snapshot.overflow.count;

      expect(snapshot.entries).toHaveLength(MAX_DISTINCT_KEYS);
      expect(snapshot.entries).not.toContainEqual(
        expect.objectContaining(DISTINCT_KEYS[MAX_DISTINCT_KEYS]),
      );
      expect(snapshot.overflow).toEqual({
        count: 3,
        durationBuckets: bucketsWith({ 0: 2, [LAST_BUCKET]: 1 }),
      });
      expect(total).toBe(MAX_DISTINCT_KEYS + 3);
    });

    it('keeps adding up keys already seen once the cap is reached', () => {
      const { aggregator } = setup();

      fillToCap(aggregator);
      aggregator.record(distinctSample(0));

      const snapshot = aggregator.takeSnapshot();

      expect(snapshot.entries[0]).toEqual(
        expect.objectContaining({ ...DISTINCT_KEYS[0], count: 2 }),
      );
      expect(snapshot.overflow.count).toBe(0);
    });

    it('frees the cap on a new window', () => {
      const { aggregator } = setup();

      fillToCap(aggregator);
      aggregator.takeSnapshot();
      aggregator.record(distinctSample(MAX_DISTINCT_KEYS));

      const snapshot = aggregator.takeSnapshot();

      expect(snapshot.entries).toEqual([
        expect.objectContaining({ ...DISTINCT_KEYS[MAX_DISTINCT_KEYS], count: 1 }),
      ]);
      expect(snapshot.overflow.count).toBe(0);
    });
  });

  describe('duration buckets', () => {
    it.each([
      [0, 0],
      [10, 0],
      [10.1, 1],
      [50, 1],
      [51, 2],
      [100, 2],
      [250, 3],
      [500, 4],
      [1000, 5],
      [2500, 6],
      [5000, 7],
      [10000, 8],
      [30000, 9],
      [60000, 10],
      [60001, LAST_BUCKET],
      [-5, 0],
      [Number.NaN, LAST_BUCKET],
      [Number.POSITIVE_INFINITY, LAST_BUCKET],
    ])('puts %p ms in bucket %p', (durationMs, bucket) => {
      const { aggregator } = setup();

      aggregator.record(sample({ durationMs }));

      expect(aggregator.takeSnapshot().entries[0].durationBuckets).toEqual(
        bucketsWith({ [bucket]: 1 }),
      );
    });
  });

  describe('run ids', () => {
    const entryOf = (aggregator: StepMetricsAggregator) => aggregator.takeSnapshot().entries[0];

    it('keeps the run id of a failed step on its entry', () => {
      const { aggregator } = setup();

      aggregator.record(sample({ runId: '48213' }));

      expect(entryOf(aggregator).runIds).toEqual(['48213']);
    });

    it('keeps the first 3 distinct run ids of the window, however many runs failed', () => {
      const { aggregator } = setup();

      ['1', '2', '2', '3', '4', '5'].forEach(runId => aggregator.record(sample({ runId })));
      const entry = entryOf(aggregator);

      expect(entry.runIds).toEqual(['1', '2', '3']);
      expect(entry.count).toBe(6);
    });

    it.each(['success', 'awaiting-input'] as const)('carries no run id on a %s entry', status => {
      const { aggregator } = setup();

      aggregator.record(
        sample({ status, errorKind: undefined, errorClass: undefined, runId: '48213' }),
      );

      expect(entryOf(aggregator)).not.toHaveProperty('runIds');
    });

    it.each(['run-1', '0', '042', ''])(
      'leaves out %p, which is not a Forest run id, and still counts the step',
      runId => {
        const { aggregator } = setup();

        aggregator.record(sample({ runId }));
        const entry = entryOf(aggregator);

        expect(entry).not.toHaveProperty('runIds');
        expect(entry.count).toBe(1);
      },
    );

    it('carries no run id on the overflow counter', () => {
      const { aggregator } = setup();

      for (let i = 0; i < MAX_DISTINCT_KEYS; i += 1) aggregator.record(distinctSample(i));
      aggregator.record(sample({ errorClass: 'Unexpected', runId: '7' }));

      expect(aggregator.takeSnapshot().overflow).toEqual({
        count: 1,
        durationBuckets: bucketsWith({ 0: 1 }),
      });
    });

    it('starts each window with no run id', () => {
      const { aggregator } = setup();

      aggregator.record(sample({ runId: '1' }));
      aggregator.takeSnapshot();
      aggregator.record(sample({ runId: '2' }));

      expect(entryOf(aggregator).runIds).toEqual(['2']);
    });
  });

  it('produces snapshots that pass the allowlist schema', () => {
    const { aggregator } = setup();

    for (let i = 0; i < MAX_DISTINCT_KEYS; i += 1) {
      aggregator.record(distinctSample(i));
    }

    aggregator.record(sample({ errorClass: 'not a class', durationMs: Number.NaN }));
    aggregator.record({
      stepType: StepType.Guidance,
      status: 'success',
      unexpected: false,
      durationMs: -1,
      runId: '1',
    });

    const full = aggregator.takeSnapshot();
    const empty = aggregator.takeSnapshot();

    expect(StepMetricsSnapshotSchema.safeParse(full).success).toBe(true);
    expect(StepMetricsSnapshotSchema.safeParse(empty).success).toBe(true);
  });

  describe('token usage', () => {
    function usage(overrides: Partial<TokenUsageSample> = {}): TokenUsageSample {
      return {
        stepType: StepType.UpdateRecord,
        model: 'gpt-4.1',
        inputTokens: 1200,
        outputTokens: 80,
        cachedTokens: 1000,
        ...overrides,
      };
    }

    it("adds one call's input, output and cached tokens under its model and step type", () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage());

      expect(aggregator.takeSnapshot().tokens).toEqual([
        {
          stepType: StepType.UpdateRecord,
          model: 'gpt-4.1',
          inputTokens: 1200,
          outputTokens: 80,
          cachedTokens: 1000,
        },
      ]);
    });

    it('sums the calls of one model and step type in one entry', () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage());
      aggregator.recordTokenUsage(usage({ inputTokens: 300, outputTokens: 20, cachedTokens: 0 }));

      expect(aggregator.takeSnapshot().tokens).toEqual([
        {
          stepType: StepType.UpdateRecord,
          model: 'gpt-4.1',
          inputTokens: 1500,
          outputTokens: 100,
          cachedTokens: 1000,
        },
      ]);
    });

    it('keeps another step type or another model in its own entry', () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage());
      aggregator.recordTokenUsage(usage({ stepType: StepType.Condition }));
      aggregator.recordTokenUsage(usage({ model: 'claude-sonnet-4-5' }));

      expect(
        aggregator.takeSnapshot().tokens.map(({ stepType, model }) => [stepType, model]),
      ).toEqual([
        [StepType.UpdateRecord, 'gpt-4.1'],
        [StepType.Condition, 'gpt-4.1'],
        [StepType.UpdateRecord, 'claude-sonnet-4-5'],
      ]);
    });

    it.each(['acme-prod-gpt4', 'anthropic.claude-sonnet-4-5-20250929-v1:0', 'GPT-4.1', ''])(
      'sends model %j, which is off the known list, as other',
      model => {
        const { aggregator } = setup();

        aggregator.recordTokenUsage(usage({ model }));

        expect(aggregator.takeSnapshot().tokens).toEqual([
          expect.objectContaining({ model: OTHER_AI_MODEL, inputTokens: 1200 }),
        ]);
      },
    );

    it.each([
      ['gpt-4.1-2025-04-14', 'gpt-4.1'],
      ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5'],
    ])('counts the dated id %s under its base model %s', (model, baseModel) => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage({ model }));

      expect(aggregator.takeSnapshot().tokens).toEqual([
        expect.objectContaining({ model: baseModel }),
      ]);
    });

    it('adds the calls of two unknown models to the same other entry', () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage({ model: 'deployment-a' }));
      aggregator.recordTokenUsage(usage({ model: 'deployment-b' }));

      expect(aggregator.takeSnapshot().tokens).toEqual([
        expect.objectContaining({ model: OTHER_AI_MODEL, inputTokens: 2400 }),
      ]);
    });

    it('starts each window with no tokens', () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage());
      aggregator.takeSnapshot();

      expect(aggregator.takeSnapshot().tokens).toEqual([]);
    });

    it('produces a snapshot with tokens that passes the allowlist schema', () => {
      const { aggregator } = setup();

      aggregator.recordTokenUsage(usage());
      aggregator.recordTokenUsage(usage({ model: 'acme-deployment' }));

      expect(StepMetricsSnapshotSchema.safeParse(aggregator.takeSnapshot()).success).toBe(true);
    });
  });
});
