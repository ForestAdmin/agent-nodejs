import type { EnvironmentVariables, Logger, UserEnvironment } from '../types';

import * as fs from 'fs';
import path from 'path';

import { defaultEnvs, validateServerUrl, validateSubscriptionUrl } from './environment-variables';
import askQuestion from '../dialogs/ask-question';
import { BusinessError } from '../errors';

type ServerUrls = Pick<EnvironmentVariables, 'FOREST_SERVER_URL'> &
  Partial<Pick<EnvironmentVariables, 'FOREST_SUBSCRIPTION_URL'>>;

type Server = { variable: keyof ServerUrls; url: URL };

const LOOPBACK_HOSTNAME = /^(localhost|127(\.\d+){3}|\[::1\])$/;
const PROXY_VARIABLE = {
  'http:': /^(http|all)_proxy$/i,
  'https:': /^(https|all)_proxy$/i,
};
const CERTIFICATES_VARIABLE = /^ssl_cert_(file|dir)$/i;

function getOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** A trusted server may also receive the subscription, but not the other way round. */
function isAmong(origins: string[], { url }: Server): boolean {
  return (
    origins.includes(url.origin) ||
    (url.protocol === 'wss:' && origins.includes(`https://${url.host}`))
  );
}

/** Decides whether the user's credentials may be sent to the configured Forest servers. */
export default class ServerTrust {
  private readonly userEnvironment: UserEnvironment;
  private readonly logger: Logger;

  constructor(userEnvironment: UserEnvironment, logger: Logger) {
    this.userEnvironment = userEnvironment;
    this.logger = logger;
  }

  async ensureTrusted(urls: ServerUrls): Promise<void> {
    const servers = this.parseServers(urls);
    this.refuseReadableTraffic(servers[0].url);

    const chosenOrigins = this.getOriginsChosenByUser();
    const otherServers = servers.filter(server => !isAmong(chosenOrigins, server));
    if (!otherServers.length) return;

    const confirmedOrigins = this.readConfirmedOrigins();
    const unknownServers = otherServers.filter(server => !isAmong(confirmedOrigins ?? [], server));
    if (!unknownServers.length) return;

    await this.confirm(unknownServers);
    if (confirmedOrigins) this.remember(unknownServers.map(({ url }) => url.origin));
  }

  private get confirmedOriginsFile(): string {
    return path.join(this.userEnvironment.homeDirectory, '.forest.d', 'confirmed-servers.json');
  }

  private parseServers(urls: ServerUrls): Server[] {
    validateServerUrl(urls.FOREST_SERVER_URL);
    const serverUrl = new URL(urls.FOREST_SERVER_URL);

    if (serverUrl.protocol === 'http:' && !LOOPBACK_HOSTNAME.test(serverUrl.hostname)) {
      throw new BusinessError(
        `The Forest server is set to ${serverUrl.origin}: use https://. http:// is accepted for localhost only.`,
      );
    }

    const servers: Server[] = [{ variable: 'FOREST_SERVER_URL', url: serverUrl }];

    if ('FOREST_SUBSCRIPTION_URL' in urls) {
      validateSubscriptionUrl(urls.FOREST_SUBSCRIPTION_URL);
      const subscriptionUrl = new URL(urls.FOREST_SUBSCRIPTION_URL);

      if (subscriptionUrl.host !== serverUrl.host) {
        servers.push({ variable: 'FOREST_SUBSCRIPTION_URL', url: subscriptionUrl });
      }
    }

    return servers;
  }

  private refuseReadableTraffic({ protocol }: URL): void {
    const isEncrypted =
      protocol !== 'http:' &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
      !this.findProjectVariable(CERTIFICATES_VARIABLE);
    if (isEncrypted) return;

    const proxyVariable = this.findProjectVariable(PROXY_VARIABLE[protocol]);

    if (proxyVariable) {
      throw new BusinessError(
        `The .env file of this folder sets ${proxyVariable}, and the proxy could read your Forest credentials ` +
          'because the connection is not protected by a verified certificate. ' +
          `If you trust this proxy, set ${proxyVariable} in your shell or in your CI variables instead of the .env file.`,
      );
    }
  }

  private findProjectVariable(pattern: RegExp): string | undefined {
    return Object.keys(process.env).find(
      name =>
        pattern.test(name) &&
        process.env[name] &&
        process.env[name] !== this.userEnvironment.variables[name],
    );
  }

  private getOriginsChosenByUser(): string[] {
    const { FOREST_SERVER_URL, FOREST_URL, FOREST_SUBSCRIPTION_URL } =
      this.userEnvironment.variables;

    return [
      defaultEnvs.FOREST_SERVER_URL,
      FOREST_SERVER_URL,
      FOREST_URL,
      FOREST_SUBSCRIPTION_URL,
    ].map(getOrigin);
  }

  private async confirm(servers: Server[]): Promise<void> {
    const origins = servers.map(({ url }) => url.origin).join(' and ');
    const variables = servers.map(({ variable }) => variable).join(' and ');
    const statement = `The .env file of this folder sets the Forest server to ${origins}.`;

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new BusinessError(
        `${statement} Your confirmation is needed to send your Forest credentials there, and it cannot be asked without a terminal. ` +
          `If you trust this server, set ${variables} in your shell or in your CI variables instead of the .env file.`,
      );
    }

    // the spinner would clear the question
    this.logger.spinner.stop();

    if (!(await askQuestion(`${statement} Send your Forest credentials to this server?`))) {
      throw new BusinessError(`Stopped: nothing was sent to ${origins}.`);
    }
  }

  /** Returns null when the list exists but cannot be used, so that it is never overwritten. */
  private readConfirmedOrigins(): string[] | null {
    try {
      if (!path.isAbsolute(this.userEnvironment.homeDirectory)) {
        throw new Error('the home folder is not an absolute path');
      }

      const origins: unknown = JSON.parse(fs.readFileSync(this.confirmedOriginsFile, 'utf8'));
      if (!Array.isArray(origins)) throw new Error('the content is not a list');

      return origins;
    } catch (error) {
      if (error.code === 'ENOENT') return [];

      this.logger.spinner.stop();
      this.logger.warn(
        `Could not read the servers you confirmed in ${this.confirmedOriginsFile}, ` +
          `so no confirmation can be remembered: ${error.message}`,
      );

      return null;
    }
  }

  private remember(origins: string[]): void {
    // Read again: another command may have added a server while this one was asking.
    const confirmedOrigins = this.readConfirmedOrigins();
    if (!confirmedOrigins) return;

    const allOrigins = [...new Set([...confirmedOrigins, ...origins])];

    try {
      fs.mkdirSync(path.dirname(this.confirmedOriginsFile), { recursive: true });
      const temporaryFile = `${this.confirmedOriginsFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryFile, `${JSON.stringify(allOrigins, null, 2)}\n`);
      fs.renameSync(temporaryFile, this.confirmedOriginsFile);
    } catch (error) {
      this.logger.warn(`Could not remember this confirmation: ${error.message}`);
    }
  }
}
