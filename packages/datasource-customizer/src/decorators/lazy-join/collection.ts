import type {
  AggregateResult,
  Aggregation,
  Caller,
  FieldSchema,
  Filter,
  ManyToOneSchema,
  PaginatedFilter,
  Projection,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { CollectionDecorator } from '@forestadmin/datasource-toolkit';

// Zero is a key as any other. An empty text most often stands for none.
const isKey = (value: unknown) => Boolean(value) || value === 0;

export default class LazyJoinDecorator extends CollectionDecorator {
  override async list(
    caller: Caller,
    filter: PaginatedFilter,
    projection: Projection,
  ): Promise<RecordData[]> {
    const { relations } = projection;
    const refinedProjection = projection.replace(field => this.refineField(field, relations));
    const refinedFilter = await this.refineFilter(caller, filter);

    const records = await this.childCollection.list(caller, refinedFilter, refinedProjection);

    const lazyRelations = this.getLazyRelations(relations);

    records.forEach(record => {
      lazyRelations.forEach(([name, { foreignKey, foreignKeyTarget }]) => {
        if (isKey(record[foreignKey])) record[name] = { [foreignKeyTarget]: record[foreignKey] };
      });

      // Once every relation is filled, as several may share a key.
      lazyRelations.forEach(([, { foreignKey }]) => {
        if (!projection.includes(foreignKey)) delete record[foreignKey];
      });
    });

    return records;
  }

  override async aggregate(
    caller: Caller,
    filter: Filter,
    aggregation: Aggregation,
    limit?: number,
  ): Promise<AggregateResult[]> {
    const { relations } = aggregation.projection;
    const refinedAggregation = aggregation.replaceFields(field =>
      this.refineField(field, relations),
    );
    const refinedFilter = await this.refineFilter(caller, filter);

    const results = await this.childCollection.aggregate(
      caller,
      refinedFilter,
      refinedAggregation,
      limit,
    );

    const lazyRelations = this.getLazyRelations(relations);

    results.forEach(({ group }) => {
      lazyRelations.forEach(([name, { foreignKey, foreignKeyTarget }]) => {
        if (isKey(group[foreignKey])) group[`${name}:${foreignKeyTarget}`] = group[foreignKey];
      });

      lazyRelations.forEach(([, { foreignKey }]) => delete group[foreignKey]);
    });

    return results;
  }

  private isLazyRelationProjection(relation: FieldSchema, relationProjection: Projection) {
    return (
      relation.type === 'ManyToOne' &&
      relationProjection.length === 1 &&
      relationProjection[0] === relation.foreignKeyTarget
    );
  }

  private refineField(field: string, relations: Record<string, Projection>): string {
    if (!field.includes(':')) return field;

    const relationName = field.split(':')[0];
    const relation = this.schema.fields[relationName] as ManyToOneSchema;
    const relationProjection = relations[relationName];

    return this.isLazyRelationProjection(relation, relationProjection)
      ? relation.foreignKey
      : field;
  }

  override async refineFilter(caller: Caller, filter?: PaginatedFilter): Promise<PaginatedFilter> {
    if (filter?.conditionTree) {
      const { relations } = filter.conditionTree.projection;
      filter.conditionTree = filter.conditionTree.replaceFields(field =>
        this.refineField(field, relations),
      );
    }

    return filter;
  }

  private getLazyRelations(relations: Record<string, Projection>): [string, ManyToOneSchema][] {
    return Object.entries(relations)
      .filter(([name, projection]) =>
        this.isLazyRelationProjection(this.schema.fields[name], projection),
      )
      .map(([name]) => [name, this.schema.fields[name] as ManyToOneSchema]);
  }
}
