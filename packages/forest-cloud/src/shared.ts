import type { EnvironmentVariables, MakeCommands } from './types';

// eslint-disable-next-line import/prefer-default-export
export const loginIfMissingAuthAndReturnEnvironmentVariables = async ({
  login,
  logger,
  getEnvironmentVariables,
  serverTrust,
}: Pick<
  MakeCommands,
  'login' | 'logger' | 'getEnvironmentVariables' | 'serverTrust'
>): Promise<EnvironmentVariables> => {
  const vars = await getEnvironmentVariables();
  await serverTrust.ensureTrusted(vars);
  if (vars.FOREST_AUTH_TOKEN) return vars;

  // must be sure to stop the spinner before calling login
  // because the spinner will clear the process.stdout
  logger.spinner.stop();
  await login(vars.FOREST_SERVER_URL);

  return getEnvironmentVariables();
};
