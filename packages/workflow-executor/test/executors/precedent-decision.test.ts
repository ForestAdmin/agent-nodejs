import decideFromPrecedents from '../../src/executors/precedent-decision';
import { PrecedentsConfigSchema } from '../../src/types/validated/step-definition';

// Texts starting with the same word get the same vector (distance 0); different words are orthogonal.
jest.mock('@huggingface/transformers', () => ({
  pipeline: async () => async (texts: string[]) => ({
    tolist: () =>
      texts.map(t => ['wine', 'gold', 'cars'].map(w => (t.startsWith(w) ? 1 : 0))),
  }),
}));

const config = PrecedentsConfigSchema.parse({
  memoryCollection: 'memory',
  textField: 'case_text',
  decisionField: 'decision',
  recordTextField: 'business_description',
  optionValues: { Approve: 'approved', Reject: 'rejected' },
  autoOptions: ['Approve'],
});
const record = { collectionName: 'companies', recordId: [1], stepIndex: 0 };

function agentWith(description: string, memory: Array<[string, string]>) {
  return {
    getRecord: async () => ({ values: { business_description: description } }),
    listRecords: async () => memory.map(([case_text, decision]) => ({ case_text, decision })),
  } as never;
}

describe('decideFromPrecedents', () => {
  it('takes an auto option when the similar decisions agree', async () => {
    const memory: Array<[string, string]> = [1, 2, 3, 4, 5].map(i => [`wine ${i}`, 'approved']);
    const d = await decideFromPrecedents(config, agentWith('wine shop', memory), record);

    expect(d).toMatchObject({ selectedOption: 'Approve', proposedValue: 'approved', confidence: 1 });
  });

  it('only proposes an option that is not automatic', async () => {
    const memory: Array<[string, string]> = [1, 2, 3, 4].map(i => [`gold ${i}`, 'rejected']);
    const d = await decideFromPrecedents(config, agentWith('gold trading', memory), record);

    expect(d).toMatchObject({ selectedOption: null, proposedOption: 'Reject' });
  });

  it('counts a decision no branch maps to, and then decides nothing on its own', async () => {
    const memory: Array<[string, string]> = [
      ...[1, 2, 3].map(i => [`cars ${i}`, 'on_hold'] as [string, string]),
      ['cars 4', 'approved'],
    ];
    const d = await decideFromPrecedents(config, agentWith('cars export', memory), record);

    expect(d).toMatchObject({ selectedOption: null, proposedOption: null, proposedValue: 'on_hold' });
    expect(d.confidence).toBeCloseTo(0.75);
  });

  it('leaves the decision to a person below the minimum of similar decisions', async () => {
    const memory: Array<[string, string]> = [
      ['wine 1', 'approved'],
      ['gold 1', 'rejected'],
    ];
    const d = await decideFromPrecedents(config, agentWith('wine bar', memory), record);

    expect(d.selectedOption).toBeNull();
    expect(d.reasoning).toMatch(/^1 similar past decision, 4 needed/);
  });
});
