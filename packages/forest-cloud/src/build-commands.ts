import type { EnvironmentVariables, LoginVariables, UserEnvironment } from './types';

import fsSync from 'fs';
import os from 'os';
import path from 'path';

import createLogger from './externals/logger';
import login from './externals/login';
import makeCommands from './make-commands';
import BootstrapPathManager from './services/bootstrap-path-manager';
import DistPathManager from './services/dist-path-manager';
import { getEnvironmentVariables } from './services/environment-variables';
import EventSubscriber from './services/event-subscriber';
import generateDatasourceConfigFile from './services/generate-datasource-config-file';
import HttpServer from './services/http-server';
import latestVersion from './services/latest-version';
import ServerTrust from './services/server-trust';
import refuseNetworkTokenPath from './services/token-path';

const buildHttpServer = (envs: EnvironmentVariables): HttpServer => {
  return new HttpServer(envs.FOREST_SERVER_URL, envs.FOREST_ENV_SECRET, envs.FOREST_AUTH_TOKEN);
};

const buildEventSubscriber = (envs: EnvironmentVariables): EventSubscriber => {
  return new EventSubscriber(envs.FOREST_SUBSCRIPTION_URL, envs.FOREST_AUTH_TOKEN);
};

function getCurrentVersion() {
  const { version } = JSON.parse(
    fsSync.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'),
  );

  return version;
}

export default function buildCommands(userEnvironment: UserEnvironment) {
  const logger = createLogger();

  return makeCommands({
    getEnvironmentVariables: async () => {
      refuseNetworkTokenPath(userEnvironment);

      return getEnvironmentVariables();
    },
    buildHttpServer,
    buildEventSubscriber,
    login: (variables: LoginVariables) => login(logger, variables, userEnvironment),
    logger,
    serverTrust: new ServerTrust(userEnvironment, logger),
    getCurrentVersion,
    getLatestVersion: (packageName: string) => latestVersion(packageName, userEnvironment),
    generateDatasourceConfigFile,
    bootstrapPathManager: new BootstrapPathManager(os.tmpdir(), os.homedir()),
    distPathManager: new DistPathManager(),
  });
}
