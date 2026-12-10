import type AgentWithLog from './agent-with-log';
import type { RecordRef } from '../types/validated/collection';
import { type PrecedentsConfig, PrecedentsConfigSchema } from '../types/validated/step-definition';

// POC: decides a Decision step from the client's own past decisions. The memory is read through the
// agent and embedded here, in the client's runtime, with a local model: no text leaves it.

const MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
// ponytail: one memory read per run and an in-process vector cache; a vector index beyond ~50k rows
const MEMORY_LIMIT = 5000;

let extractor: Promise<(texts: string[], o: object) => Promise<{ tolist(): number[][] }>> | undefined;
const vectors = new Map<string, number[]>();

async function embed(texts: string[]): Promise<number[][]> {
  const missing = [...new Set(texts.filter(t => !vectors.has(t)))];

  if (missing.length) {
    extractor ??= import('@huggingface/transformers').then(
      m => m.pipeline('feature-extraction', MODEL, { dtype: 'fp32' }) as never,
    );
    const out = (await (await extractor)(missing, { pooling: 'mean', normalize: true })).tolist();
    missing.forEach((t, i) => vectors.set(t, out[i]));
  }

  return texts.map(t => vectors.get(t) as number[]);
}

// ponytail: POC fallback, config keyed by Decision title in PRECEDENTS_CONFIG, until the editor writes it
export function precedentsByTitle(title: string | undefined): PrecedentsConfig | undefined {
  if (!title || !process.env.PRECEDENTS_CONFIG) return undefined;
  const raw = (JSON.parse(process.env.PRECEDENTS_CONFIG) as Record<string, unknown>)[title];

  return raw ? PrecedentsConfigSchema.parse(raw) : undefined;
}

export const warmUp = () => embed(['warm-up']);

export interface PrecedentDecision {
  // the option to take on its own, or null when a person must choose
  selectedOption: string | null;
  proposedOption: string | null;
  // the winning past decision as stored, set even when no branch maps to it
  proposedValue?: string;
  confidence: number | null;
  reasoning: string;
  // POC: structured copy of the vote for the demo front's panel
  summary?: PrecedentSummary;
}

export interface PrecedentSummary {
  mode: 'decided' | 'proposed' | 'too-few';
  option: string | null;
  confidence: number | null;
  similarCount: number;
  needed: number;
  autoConfidence: number;
  group?: string;
  votes: { option: string; share: number; count: number }[];
  cited: { option: string; decidedBy: string; similarity: number; text: string; reason?: string; decidedAt?: string }[];
}

const clip = (t: unknown, n: number) => {
  const s = String(t ?? '');

  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

export default async function decideFromPrecedents(
  config: PrecedentsConfig,
  agent: AgentWithLog,
  record: RecordRef,
): Promise<PrecedentDecision> {
  const fields = [config.recordTextField, ...(config.recordGroupField ? [config.recordGroupField] : [])];
  const { values } = await agent.getRecord({
    collection: record.collectionName,
    id: record.recordId,
    fields,
  });
  const text = values[config.recordTextField];

  if (typeof text !== 'string' || !text.trim()) {
    return {
      selectedOption: null,
      proposedOption: null,
      confidence: null,
      reasoning: `No ${config.recordTextField} on this record: nothing to compare. A person decides.`,
    };
  }

  const group = config.recordGroupField ? values[config.recordGroupField] : undefined;
  const memory = await agent.listRecords({
    collection: config.memoryCollection,
    fields: [config.textField, config.decisionField, 'decided_by', 'decision_reason', 'decided_at'].filter(
      (f, i, a) => a.indexOf(f) === i,
    ),
    filters:
      config.groupField && group !== undefined && group !== null
        ? { field: config.groupField, operator: 'Equal', value: group }
        : undefined,
    limit: MEMORY_LIMIT,
  });

  const valueToOption = new Map(Object.entries(config.optionValues).map(([o, v]) => [v, o]));
  const label = (v: unknown) => valueToOption.get(String(v)) ?? String(v);
  const usable = memory.filter(m => typeof m[config.textField] === 'string' && m[config.decisionField]);
  const [query, ...known] = await embed([text, ...usable.map(m => m[config.textField] as string)]);
  const near = usable
    .map((m, i) => ({ m, distance: Math.max(0, 1 - known[i].reduce((s, x, j) => s + x * query[j], 0)) }))
    .sort((a, b) => a.distance - b.distance)
    .filter(p => p.distance <= config.maxDistance)
    .slice(0, config.k);

  const distinct = near
    .filter((p, i) => near.findIndex(q => q.m[config.textField] === p.m[config.textField]) === i)
    .slice(0, 3);
  const summaryCited = distinct.map(({ m, distance }) => ({
    option: label(m[config.decisionField]),
    decidedBy: String(m.decided_by ?? 'unknown'),
    similarity: 1 - distance,
    text: String(m[config.textField]),
    reason: m.decision_reason ? String(m.decision_reason) : undefined,
    decidedAt: m.decided_at ? String(m.decided_at) : undefined,
  }));
  const base = {
    similarCount: near.length,
    needed: config.minPrecedents,
    autoConfidence: config.autoConfidence,
    group: group !== undefined && group !== null ? String(group) : undefined,
    cited: summaryCited,
  };
  const cited = distinct
    .map(
      ({ m, distance }) =>
        `- ${label(m[config.decisionField])} (${clip(m.decided_by, 24) || 'unknown'}, distance ${distance.toFixed(2)}): "${clip(m[config.textField], 70)}"${m.decision_reason ? ` (${clip(m.decision_reason, 60)})` : ''}`,
    );

  if (near.length < config.minPrecedents) {
    const found = near.length === 0 ? 'No similar past decision' : `${near.length} similar past decision${near.length > 1 ? 's' : ''}`;

    return {
      selectedOption: null,
      proposedOption: null,
      confidence: null,
      reasoning: [`${found}, ${config.minPrecedents} needed to propose one: a person decides.`, ...cited].join('\n'),
      summary: { ...base, mode: 'too-few', option: null, confidence: null, votes: [] },
    };
  }

  // every past decision votes, even one no branch maps to (it then proposes nothing on its own)
  const weights = new Map<string, number>();
  const counts = new Map<string, number>();
  near.forEach(({ m, distance }) => {
    const value = String(m[config.decisionField]);
    weights.set(value, (weights.get(value) ?? 0) + (1 - distance));
    counts.set(value, (counts.get(value) ?? 0) + 1);
  });
  const total = [...weights.values()].reduce((s, w) => s + w, 0);
  const [value, weight] = [...weights].sort((a, b) => b[1] - a[1])[0];
  const option = valueToOption.get(value) ?? null;
  const confidence = weight / [...weights.values()].reduce((s, w) => s + w, 0);
  const auto = !!option && config.autoOptions.includes(option) && confidence >= config.autoConfidence;
  const head = `${auto ? 'Decided' : 'Proposed'}: ${label(value)} (${Math.round(confidence * 100)}%, ${near.length} similar past decisions${group !== undefined ? ` in ${String(group)}` : ''})${auto ? '' : ': a person confirms.'}`;

  return {
    selectedOption: auto ? option : null,
    proposedOption: option,
    proposedValue: value,
    confidence,
    reasoning: [head, ...cited].join('\n'),
    summary: {
      ...base,
      mode: auto ? 'decided' : 'proposed',
      option: label(value),
      confidence,
      votes: [...weights]
        .sort((a, b) => b[1] - a[1])
        .map(([v, w]) => ({ option: label(v), share: w / total, count: counts.get(v) ?? 0 })),
    },
  };
}

// POC: the proposal on the record, so a person sees why (the run view hides a decided Decision).
export async function writeSuggestion(
  config: PrecedentsConfig,
  agent: AgentWithLog,
  record: RecordRef,
  decision: PrecedentDecision,
): Promise<void> {
  const f = config.suggestionFields;
  if (!f) return;
  await agent.updateRecord({
    collection: record.collectionName,
    id: record.recordId,
    values: {
      [f.decision]: decision.proposedValue ?? null,
      [f.confidence]: decision.confidence === null ? null : Math.round(decision.confidence * 100),
      [f.route]: decision.selectedOption ? 'auto' : 'human_review',
      [f.explanation]: decision.reasoning,
    },
  }, { beforeCall: async () => {} });
}
