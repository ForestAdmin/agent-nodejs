import type ActionCollectionDecorator from './actions/collection';
import type { AuditRecorder, AuditedChange } from './actions/types/audit-trail';
import type BinaryCollectionDecorator from './binary/collection';
import type ChartDataSourceDecorator from './chart/datasource';
import type ComputedCollectionDecorator from './computed/collection';
import type HookCollectionDecorator from './hook/collection';
import type OperatorsEmulateCollectionDecorator from './operators-emulate/collection';
import type OverrideCollectionDecorator from './override/collection';
import type PublicationDataSourceDecorator from './publication/datasource';
import type RelationCollectionDecorator from './relation/collection';
import type RenameFieldCollectionDecorator from './rename-field/collection';
import type SchemaCollectionDecorator from './schema/collection';
import type SearchCollectionDecorator from './search/collection';
import type SegmentCollectionDecorator from './segment/collection';
import type SortEmulateCollectionDecorator from './sort-emulate/collection';
import type ValidationCollectionDecorator from './validation/collection';
import type WriteDataSourceDecorator from './write/datasource';
import type {
  Caller,
  CompositeId,
  DataSource,
  DataSourceDecorator,
  Logger,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { MissingSchemaElementError, SchemaUtils } from '@forestadmin/datasource-toolkit';

// Actions run below the binary conversion, but may also give a value the agent already exposes:
// only a Buffer is converted, or a data URI would be wrapped twice.
function exposeBuffers(
  collection: BinaryCollectionDecorator | undefined,
  record: RecordData,
): RecordData {
  const buffers = Object.entries(record).filter(([, value]) => Buffer.isBuffer(value));

  return collection && buffers.length
    ? { ...record, ...collection.convertRecord(false, Object.fromEntries(buffers)) }
    : record;
}

function exposeRecordId(
  collection: BinaryCollectionDecorator | undefined,
  recordId: AuditedChange['recordId'],
): AuditedChange['recordId'] {
  const ids = Array.isArray(recordId) ? recordId : [recordId];
  const primaryKeys = collection ? SchemaUtils.getPrimaryKeys(collection.schema) : [];
  if (ids.length !== primaryKeys.length) return recordId;

  const exposed = exposeBuffers(
    collection,
    Object.fromEntries(primaryKeys.map((name, index) => [name, ids[index]])),
  );
  const exposedIds = primaryKeys.map(name => exposed[name]) as CompositeId;

  return Array.isArray(recordId) ? exposedIds : exposedIds[0];
}

export type Options = {
  ignoreMissingSchemaElementErrors?: boolean;
};

export default abstract class DecoratorsStackBase {
  protected customizations: Array<(logger: Logger) => Promise<void>> = [];
  private options: Required<Options>;
  private logger: Logger | null = null;

  public dataSource: DataSource;

  auditRecorder: AuditRecorder | null = null;

  action: DataSourceDecorator<ActionCollectionDecorator>;
  binary: DataSourceDecorator<BinaryCollectionDecorator>;
  chart: ChartDataSourceDecorator;
  earlyComputed: DataSourceDecorator<ComputedCollectionDecorator>;
  earlyOpEmulate: DataSourceDecorator<OperatorsEmulateCollectionDecorator>;
  hook: DataSourceDecorator<HookCollectionDecorator>;
  internalHook: DataSourceDecorator<HookCollectionDecorator>;
  lateComputed: DataSourceDecorator<ComputedCollectionDecorator>;
  lateOpEmulate: DataSourceDecorator<OperatorsEmulateCollectionDecorator>;
  publication: PublicationDataSourceDecorator;
  relation: DataSourceDecorator<RelationCollectionDecorator>;
  renameField: DataSourceDecorator<RenameFieldCollectionDecorator>;
  schema: DataSourceDecorator<SchemaCollectionDecorator>;
  search: DataSourceDecorator<SearchCollectionDecorator>;
  segment: DataSourceDecorator<SegmentCollectionDecorator>;
  sortEmulate: DataSourceDecorator<SortEmulateCollectionDecorator>;
  validation: DataSourceDecorator<ValidationCollectionDecorator>;
  write: WriteDataSourceDecorator;
  override: DataSourceDecorator<OverrideCollectionDecorator>;

  /** Whether the last build which succeeded ran a final plugin, `undefined` until one succeeds. */
  private builtWithFinalCustomization?: boolean;

  /** Runs after the whole queue, including what is queued between two restarts. */
  finalCustomization?: (logger: Logger) => Promise<void>;

  constructor(options: Options) {
    this.options = {
      ignoreMissingSchemaElementErrors: false,
      ...(options || {}),
    };
  }

  // Actions run below `renameField`, while the audit trail and its `redact` option use the names the
  // agent exposes: without the translation, a renamed field would escape redaction.
  // The layers are those of the stack running the action: a restart replaces the ones of `this`
  // before the customizations are applied again.
  protected async recordChange(
    {
      binary,
      publication,
      renameField,
    }: Pick<DecoratorsStackBase, 'binary' | 'publication' | 'renameField'>,
    caller: Caller,
    change: AuditedChange,
  ): Promise<void> {
    if (!this.auditRecorder) {
      this.logger?.(
        'Warn',
        'context.auditTrail.record() is ignored: it only works in actions defined on the agent.',
      );

      return;
    }

    if (change && !publication.isPublished(change.collection)) {
      this.logger?.(
        'Warn',
        `context.auditTrail.record() is ignored: the collection "${change.collection}" was removed.`,
      );

      return;
    }

    const collection = renameField.collections.find(({ name }) => name === change?.collection);
    const binaryCollection = binary.collections.find(({ name }) => name === change?.collection);

    const expose = (record: RecordData | null) => {
      if (!record) return record;

      const renamed = new Map<string, unknown>();

      for (const [name, value] of Object.entries(exposeBuffers(binaryCollection, record))) {
        const exposedName = collection?.getExposedName(name) ?? name;
        // An unknown field can bear the name another one is exposed under: the real field wins.
        if (exposedName !== name || !renamed.has(name)) renamed.set(exposedName, value);
      }

      return Object.fromEntries(renamed);
    };

    await this.auditRecorder(
      caller,
      change && {
        ...change,
        recordId: exposeRecordId(binaryCollection, change.recordId),
        before: expose(change.before),
        after: expose(change.after),
      },
    );
  }

  abstract buildStack(dataSource: DataSource): void;

  backupStack() {
    return {
      action: this.action,
      binary: this.binary,
      chart: this.chart,
      earlyComputed: this.earlyComputed,
      earlyOpEmulate: this.earlyOpEmulate,
      hook: this.hook,
      internalHook: this.internalHook,
      lateComputed: this.lateComputed,
      lateOpEmulate: this.lateOpEmulate,
      publication: this.publication,
      relation: this.relation,
      renameField: this.renameField,
      schema: this.schema,
      search: this.search,
      segment: this.segment,
      sortEmulate: this.sortEmulate,
      validation: this.validation,
      write: this.write,
      override: this.override,
    };
  }

  restoreStack(stack) {
    this.action = stack.action;
    this.binary = stack.binary;
    this.chart = stack.chart;
    this.earlyComputed = stack.earlyComputed;
    this.earlyOpEmulate = stack.earlyOpEmulate;
    this.hook = stack.hook;
    this.internalHook = stack.internalHook;
    this.lateComputed = stack.lateComputed;
    this.lateOpEmulate = stack.lateOpEmulate;
    this.publication = stack.publication;
    this.relation = stack.relation;
    this.renameField = stack.renameField;
    this.schema = stack.schema;
    this.search = stack.search;
    this.segment = stack.segment;
    this.sortEmulate = stack.sortEmulate;
    this.validation = stack.validation;
    this.write = stack.write;
    this.override = stack.override;
  }

  queueCustomization(customization: (logger: Logger) => Promise<void>): void {
    this.customizations.push(customization);
  }

  /**
   * Apply all customizations
   * Plugins may queue new customizations, or call other plugins which will queue customizations.
   *
   * This method will be called recursively and clears the queue at each recursion to ensure
   * that all customizations are applied in the right order.
   */
  async applyQueuedCustomizations(logger: Logger, dataSource: DataSource): Promise<void> {
    const hasWorkingStack =
      this.builtWithFinalCustomization === true ||
      (this.builtWithFinalCustomization === false && !this.finalCustomization);
    this.logger = logger;

    // backup customization, stack and last datasource
    const customizationsBackup = Array.from(this.customizations);
    const stackBackup = this.backupStack();
    const dataSourceBackup = this.dataSource;

    this.buildStack(dataSource);

    try {
      await this._applyQueuedCustomizations(logger);

      if (this.finalCustomization) {
        await this.finalCustomization(logger);
        await this._applyQueuedCustomizations(logger);
      }

      this.builtWithFinalCustomization = !!this.finalCustomization;
    } catch (error) {
      // A stack whose build failed is incomplete: keeping it would serve it without its final plugin.
      if (!hasWorkingStack) {
        throw error;
      } else {
        this.restoreStack(stackBackup);
        this.dataSource = dataSourceBackup;
        logger(
          'Error',
          `Agent failed to restart with the new configuration. Retaining the previous one.\n  ${error}`,
        );
      }
    } finally {
      this.customizations = customizationsBackup;
    }
  }

  private async _applyQueuedCustomizations(logger: Logger): Promise<void> {
    const queuedCustomizations = this.customizations.slice();
    this.customizations.length = 0;

    while (queuedCustomizations.length) {
      const firstInQueue = queuedCustomizations.shift();

      try {
        await firstInQueue(logger); // eslint-disable-line no-await-in-loop
      } catch (e) {
        if (
          this.options.ignoreMissingSchemaElementErrors &&
          e instanceof MissingSchemaElementError
        ) {
          logger('Warn', e.message, e);
        } else {
          throw e;
        }
      }

      await this._applyQueuedCustomizations(logger); // eslint-disable-line no-await-in-loop
    }
  }
}
