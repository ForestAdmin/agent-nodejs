// What a load that ends with no record reports, so the orchestrator can tell it from one that
// loaded some and skip a Sub-workflow on it. A step skipped for an earlier empty load reports it too.
const EMPTY_LOAD_OUTCOME = { status: 'success', loadedRecordCount: 0 } as const;

export default EMPTY_LOAD_OUTCOME;
