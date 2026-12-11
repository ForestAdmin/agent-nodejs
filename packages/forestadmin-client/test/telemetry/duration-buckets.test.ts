import {
  TELEMETRY_DURATION_BUCKETS_MS,
  addToDurationBuckets,
  emptyDurationBuckets,
} from '../../src/telemetry/duration-buckets';

describe('duration buckets', () => {
  it('holds one count per bound plus one for anything slower', () => {
    expect(TELEMETRY_DURATION_BUCKETS_MS).toEqual([
      10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
    ]);
    expect(emptyDurationBuckets()).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('counts a duration in the first bucket whose bound it does not exceed', () => {
    const buckets = emptyDurationBuckets();

    addToDurationBuckets(buckets, 0);
    addToDurationBuckets(buckets, 10);
    addToDurationBuckets(buckets, 11);
    addToDurationBuckets(buckets, 60_000);

    expect(buckets).toEqual([2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
  });

  it('counts anything slower than the last bound in the last bucket', () => {
    const buckets = emptyDurationBuckets();

    addToDurationBuckets(buckets, 60_001);

    expect(buckets).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  });
});
