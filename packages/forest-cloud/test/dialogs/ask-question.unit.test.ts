import { PassThrough } from 'stream';

import askQuestion from '../../src/dialogs/ask-question';

describe('askQuestion', () => {
  const { stdin, stdout } = process;
  let input: PassThrough;

  const setStreams = (streams: Record<string, unknown>) =>
    Object.entries(streams).forEach(([name, value]) =>
      Object.defineProperty(process, name, { value, configurable: true }),
    );

  beforeEach(() => {
    input = new PassThrough();
    setStreams({ stdin: input, stdout: new PassThrough() });
  });

  afterEach(() => setStreams({ stdin, stdout }));

  it.each([
    ['yes', true],
    ['Y', true],
    ['no', false],
    ['', false],
  ])('should read the answer "%s" as %s', async (answer, expected) => {
    const result = askQuestion('Continue?');
    input.write(`${answer}\n`);

    await expect(result).resolves.toBe(expected);
  });

  it('should stop reading the terminal once it has the answer', async () => {
    const result = askQuestion('Continue?');
    input.write('yes\n');
    await result;

    expect(input.isPaused()).toBe(true);
  });

  it('should read a prompt closed without an answer as a refusal', async () => {
    const result = askQuestion('Continue?');
    input.end();

    await expect(result).resolves.toBe(false);
  });
});
