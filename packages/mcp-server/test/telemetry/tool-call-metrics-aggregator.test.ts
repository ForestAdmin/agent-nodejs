import { ToolCallMetricsSnapshotSchema } from '../../src/telemetry/tool-call-metrics';
import ToolCallMetricsAggregator from '../../src/telemetry/tool-call-metrics-aggregator';

const EMPTY_BUCKETS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

function bucketsWith(index: number, count = 1): number[] {
  const buckets = [...EMPTY_BUCKETS];
  buckets[index] = count;

  return buckets;
}

function setup() {
  let now = new Date('2026-12-10T10:00:00.000Z');
  const aggregator = new ToolCallMetricsAggregator({
    mcpServerVersion: '1.32.0',
    now: () => now,
  });

  return {
    aggregator,
    moveTo: (iso: string) => {
      now = new Date(iso);
    },
  };
}

describe('ToolCallMetricsAggregator', () => {
  it("adds a successful call and a failed call to their tool's entries", () => {
    const { aggregator, moveTo } = setup();

    aggregator.record({ tool: 'list', outcome: 'success', durationMs: 40 });
    aggregator.record({ tool: 'list', outcome: 'success', durationMs: 5 });
    aggregator.record({
      tool: 'list',
      outcome: 'error',
      errorClass: 'AgentHttpError',
      durationMs: 300,
    });
    moveTo('2026-12-10T10:01:00.000Z');

    expect(aggregator.takeSnapshot()).toEqual({
      windowStart: '2026-12-10T10:00:00.000Z',
      windowEnd: '2026-12-10T10:01:00.000Z',
      mcpServerVersion: '1.32.0',
      entries: [
        {
          tool: 'list',
          outcome: 'success',
          unexpected: false,
          count: 2,
          durationBuckets: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
        {
          tool: 'list',
          outcome: 'error',
          errorClass: 'AgentHttpError',
          unexpected: false,
          count: 1,
          durationBuckets: bucketsWith(4),
        },
      ],
    });
  });

  it('marks an Unexpected failure as unexpected, apart from known failures of the same tool', () => {
    const { aggregator } = setup();

    aggregator.record({
      tool: 'create',
      outcome: 'error',
      errorClass: 'Unexpected',
      durationMs: 1,
    });
    aggregator.record({
      tool: 'create',
      outcome: 'error',
      errorClass: 'ActivityLogBlockedError',
      durationMs: 1,
    });

    expect(aggregator.takeSnapshot().entries).toEqual([
      {
        tool: 'create',
        outcome: 'error',
        errorClass: 'Unexpected',
        unexpected: true,
        count: 1,
        durationBuckets: bucketsWith(0),
      },
      {
        tool: 'create',
        outcome: 'error',
        errorClass: 'ActivityLogBlockedError',
        unexpected: false,
        count: 1,
        durationBuckets: bucketsWith(0),
      },
    ]);
  });

  it('counts a call slower than the last bound in the last bucket', () => {
    const { aggregator } = setup();

    aggregator.record({ tool: 'executeAction', outcome: 'success', durationMs: 90_000 });

    expect(aggregator.takeSnapshot().entries[0].durationBuckets).toEqual(bucketsWith(11));
  });

  it('starts an empty window where the last one ended', () => {
    const { aggregator, moveTo } = setup();
    aggregator.record({ tool: 'list', outcome: 'success', durationMs: 1 });
    moveTo('2026-12-10T10:01:00.000Z');
    aggregator.takeSnapshot();
    moveTo('2026-12-10T10:02:00.000Z');

    expect(aggregator.takeSnapshot()).toEqual({
      windowStart: '2026-12-10T10:01:00.000Z',
      windowEnd: '2026-12-10T10:02:00.000Z',
      mcpServerVersion: '1.32.0',
      entries: [],
    });
  });

  it('builds a window the allowlist accepts', () => {
    const { aggregator } = setup();
    aggregator.record({ tool: 'describeCollection', outcome: 'success', durationMs: 12 });
    aggregator.record({
      tool: 'triggerWorkflow',
      outcome: 'error',
      errorClass: 'ToolRefusalError',
      durationMs: 12,
    });

    expect(ToolCallMetricsSnapshotSchema.safeParse(aggregator.takeSnapshot()).success).toBe(true);
  });
});

describe('ToolCallMetricsSnapshotSchema', () => {
  const validEntry = {
    tool: 'list',
    outcome: 'success',
    unexpected: false,
    count: 1,
    durationBuckets: bucketsWith(0),
  };
  const windowWith = (entry: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    windowStart: '2026-12-10T10:00:00.000Z',
    windowEnd: '2026-12-10T10:01:00.000Z',
    mcpServerVersion: '1.32.0',
    entries: [entry],
    ...extra,
  });

  it('accepts every tool the MCP server registers', () => {
    const tools = [
      'describeCollection',
      'list',
      'listRelated',
      'create',
      'update',
      'delete',
      'associate',
      'dissociate',
      'getActionForm',
      'executeAction',
      'listWorkflows',
      'triggerWorkflow',
      'getWorkflowRun',
      'requestActionFileUpload',
    ];

    tools.forEach(tool => {
      expect(
        ToolCallMetricsSnapshotSchema.safeParse(windowWith({ ...validEntry, tool })).success,
      ).toBe(true);
    });
  });

  it('refuses a tool name outside the fixed set', () => {
    const parsed = ToolCallMetricsSnapshotSchema.safeParse(
      windowWith({ ...validEntry, tool: 'my-custom-tool' }),
    );

    expect(parsed.success).toBe(false);
  });

  it('refuses a key outside the allowlist, such as a collection name', () => {
    expect(
      ToolCallMetricsSnapshotSchema.safeParse(
        windowWith({ ...validEntry, collectionName: 'users' }),
      ).success,
    ).toBe(false);
    expect(
      ToolCallMetricsSnapshotSchema.safeParse(windowWith(validEntry, { arguments: {} })).success,
    ).toBe(false);
  });

  it('refuses an error class that is not a Forest class name', () => {
    const parsed = ToolCallMetricsSnapshotSchema.safeParse(
      windowWith({
        ...validEntry,
        outcome: 'error',
        errorClass: 'Collection users not found',
      }),
    );

    expect(parsed.success).toBe(false);
  });

  it('refuses durations that do not sum to the count', () => {
    const parsed = ToolCallMetricsSnapshotSchema.safeParse(
      windowWith({ ...validEntry, count: 2, durationBuckets: bucketsWith(0) }),
    );

    expect(parsed.success).toBe(false);
  });
});
