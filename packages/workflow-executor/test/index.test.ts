import { StepType } from '../src/index';

jest.mock('@langchain/openai', () => ({ ChatOpenAI: jest.fn() }));

describe('StepType', () => {
  it('should expose exactly 9 step types', () => {
    const values = Object.values(StepType);
    expect(values).toHaveLength(9);
  });

  it.each([
    ['Condition', 'condition'],
    ['ReadRecord', 'read-record'],
    ['UpdateRecord', 'update-record'],
    ['TriggerAction', 'trigger-action'],
    ['LoadRelatedRecord', 'load-related-record'],
    ['Mcp', 'mcp'],
    ['Guidance', 'guidance'],
    ['Checklist', 'checklist'],
    ['CustomerRequest', 'customer-request'],
  ] as const)('should have %s = "%s"', (key, value) => {
    expect(StepType[key]).toBe(value);
  });
});
