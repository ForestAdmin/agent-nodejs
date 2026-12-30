import type BootstrapPathManager from './services/bootstrap-path-manager';
import type DistPathManager from './services/dist-path-manager';
import type EventSubscriber from './services/event-subscriber';
import type HttpServer from './services/http-server';
import type ServerTrust from './services/server-trust';
import type {
  CollectionCustomizer,
  DataSourceChartDefinition,
  Plugin,
  TCollectionName,
  TSchema,
} from '@forestadmin/datasource-customizer';

/**
 * This agent the central object used to customize your cloud project
 * some methods available in self-hosted, such as:
 * @method addDataSource are currently not supported in cloud
 */
export type Agent<S extends TSchema = TSchema> = {
  /**
   * Allow to interact with a decorated collection
   * @param name the name of the collection to manipulate
   * @param handle a function that provide a collection builder on the given collection name
   * @see {@link https://docs.forestadmin.com/developer-guide-agents-nodejs/agent-customization/agent-customization Documentation Link}
   * @example
   * .customizeCollection('books', books => books.renameField('xx', 'yy'))
   */
  customizeCollection<N extends TCollectionName<S>>(
    name: N,
    handle: (collection: CollectionCustomizer<S, N>) => unknown,
  ): Agent<S>;

  /**
   * Remove collections from the exported schema (they will still be usable within the agent).
   * @param names the collections to remove
   * @example
   * .removeField('aCollectionToRemove', 'anotherCollectionToRemove');
   */
  removeCollection(...names: TCollectionName<S>[]): Agent<S>;

  /**
   * Create a new API chart
   * @param name name of the chart
   * @param definition definition of the chart
   * @see {@link https://docs.forestadmin.com/developer-guide-agents-nodejs/agent-customization/charts Documentation Link}
   * @example
   * .addChart('numCustomers', (context, resultBuilder) => {
   *   return resultBuilder.distribution({
   *     tomatoes: 10,
   *     potatoes: 20,
   *     carrots: 30,
   *   });
   * })
   */
  addChart(name: string, definition: DataSourceChartDefinition<S>): Agent<S>;

  /**
   * Load a plugin across all collections
   * @param plugin instance of the plugin
   * @param options options which need to be passed to the plugin
   * @see {@link https://docs.forestadmin.com/developer-guide-agents-nodejs/agent-customization/plugins Documentation Link}
   * @example
   * import advancedExportPlugin from '@forestadmin/plugin-advanced-export';
   *
   * agent.use(advancedExportPlugin, { format: 'xlsx' });
   */
  use<Options>(plugin: Plugin<Options>, options?: Options): Agent<S>;
};

export type EnvironmentVariables = {
  TOKEN_PATH: string;
  FOREST_ENV_SECRET: string;
  FOREST_SERVER_URL: string;
  FOREST_SUBSCRIPTION_URL: string;
  FOREST_AUTH_TOKEN: string;
  NODE_TLS_REJECT_UNAUTHORIZED: string;
};

/** What the user set outside the project: captured before the .env file is loaded. */
export type UserEnvironment = {
  variables: NodeJS.ProcessEnv;
  homeDirectory: string;
  temporaryDirectory: string;
};

export type MakeCommands = {
  buildEventSubscriber: BuildEventSubscriber;
  buildHttpServer: BuildHttpServer;
  getEnvironmentVariables: () => Promise<EnvironmentVariables>;
  getCurrentVersion: () => string;
  getLatestVersion: GetLatestVersion;
  generateDatasourceConfigFile: (path: string) => Promise<void>;
  bootstrapPathManager: BootstrapPathManager;
  distPathManager: DistPathManager;
  logger: Logger;
  login: Login;
  serverTrust: ServerTrust;
};

export type Spinner = {
  start: (text?: string) => void;
  succeed: (text?: string) => void;
  warn: (text?: string) => void;
  info: (text?: string) => void;
  fail: (text?: string) => void;
  stop: () => void;
};

export type Logger = {
  spinner: Spinner;
  write: (text: string, outputType?: 'stderr' | 'stdout') => void;
  log: (text?: string, prefix?: string) => void;
  info: (text?: string, prefix?: string) => void;
  error: (text?: string, prefix?: string) => void;
  warn: (text?: string, prefix?: string) => void;
  debug: (text?: string, prefix?: string) => void;
};

export type LoginVariables = Pick<
  EnvironmentVariables,
  'FOREST_SERVER_URL' | 'TOKEN_PATH' | 'NODE_TLS_REJECT_UNAUTHORIZED'
>;

export type Login = (variables: LoginVariables) => Promise<void>;

export type GetLatestVersion = (packageName: string) => Promise<string>;

export type BuildHttpServer = (envs: EnvironmentVariables) => HttpServer;

export type BuildEventSubscriber = (vars: EnvironmentVariables) => EventSubscriber;

export type Log = { message: string; timestamp: string; level?: 'Info' | 'Warn' | 'Error' };

export type CodeCustomizationDetails = {
  date: Date;
  relativeDate: string;
  user: { name: string; email: string };
};
