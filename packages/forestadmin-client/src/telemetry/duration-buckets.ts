export const TELEMETRY_DURATION_BUCKETS_MS = [
  10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;

const SLOWER_THAN_LAST_BOUND = TELEMETRY_DURATION_BUCKETS_MS.length;

export function emptyDurationBuckets(): number[] {
  return new Array(TELEMETRY_DURATION_BUCKETS_MS.length + 1).fill(0);
}

export function addToDurationBuckets(buckets: number[], durationMs: number): void {
  const index = TELEMETRY_DURATION_BUCKETS_MS.findIndex(bound => durationMs <= bound);

  buckets[index === -1 ? SLOWER_THAN_LAST_BOUND : index] += 1;
}
