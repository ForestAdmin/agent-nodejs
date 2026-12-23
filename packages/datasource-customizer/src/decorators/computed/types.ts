import type CollectionCustomizationContext from '../../context/collection-context';
import type { TCollectionName, TFieldName, TRow, TSchema } from '../../templates';
import type { ColumnImport, ColumnReference, ColumnType } from '@forestadmin/datasource-toolkit';

export interface ComputedDefinition<
  S extends TSchema = TSchema,
  N extends TCollectionName<S> = TCollectionName<S>,
> {
  readonly columnType: ColumnType;
  readonly dependencies: TFieldName<S, N>[];
  readonly defaultValue?: unknown;
  readonly enumValues?: string[];
  /** Where the value holds keys of other collections, so scopes on them apply to it. */
  readonly references?: ColumnReference[];
  /** @internal Set by `importField`, so scopes on the collections it goes through apply to it. */
  readonly importedFrom?: ColumnImport;

  getValues(
    records: TRow<S, N>[],
    context: CollectionCustomizationContext<S, N>,
  ): Promise<unknown[]> | unknown[];
}
