import CommandTester from './command-tester';
import { setupCommandArguments } from './utils';

describe('login command', () => {
  it('should login correctly', async () => {
    const getEnvironmentVariables = jest
      .fn()
      .mockReturnValue({ FOREST_SERVER_URL: 'https://some.wrong.url' });
    const login = jest.fn();
    const setup = setupCommandArguments({ getEnvironmentVariables, login });

    const cmd = new CommandTester(setup, ['login']);
    await cmd.run();

    expect(setup.serverTrust.ensureTrusted).toHaveBeenCalledWith({
      FOREST_SERVER_URL: 'https://some.wrong.url',
    });
    expect(login).toHaveBeenCalledWith({ FOREST_SERVER_URL: 'https://some.wrong.url' });
    expect(cmd.outputs).toEqual([
      cmd.spinner.start('Logging in'),
      cmd.spinner.stop(),
      cmd.spinner.succeed('You are now logged in'),
      cmd.spinner.stop(),
    ]);
  });
});
