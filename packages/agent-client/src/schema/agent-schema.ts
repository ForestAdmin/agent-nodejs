import type { SchemaCollectionWithActions } from './action-endpoints';
import type { RelationTarget } from './relation-target';
import type { ActionEndpointsByCollection } from '../domains/action';
import type { ForestSchemaField } from '@forestadmin/forestadmin-client';

import actionEndpointsFromSchema from './action-endpoints';
import relationTargetOf from './relation-target';

export type SchemaField = Pick<ForestSchemaField, 'field'> &
  Partial<Pick<ForestSchemaField, 'reference' | 'polymorphicReferencedModels' | 'isPrimaryKey'>> & {
    displayName?: string;
  };

export interface SchemaCollection extends SchemaCollectionWithActions {
  fields?: readonly SchemaField[];
}

export type SchemaActions = ActionEndpointsByCollection[string];

export interface AgentSchemaCollection {
  readonly actions: SchemaActions;
  readonly primaryKeys: string[];
  relation(name: string): RelationTarget | null;
  displayName(field: string): string | undefined;
}

export class AgentSchema {
  readonly actionEndpoints: ActionEndpointsByCollection;

  private readonly fields = new Map<string, Map<string, SchemaField>>();

  private readonly primaryKeys = new Map<string, string[]>();

  constructor(collections: readonly SchemaCollection[]) {
    this.actionEndpoints = actionEndpointsFromSchema(collections);

    for (const collection of collections) {
      const fields = new Map((collection.fields ?? []).map(field => [field.field, field]));
      this.fields.set(collection.name, fields);
      this.primaryKeys.set(
        collection.name,
        [...fields.values()].filter(field => field.isPrimaryKey).map(field => field.field),
      );
    }
  }

  collection(name: string): AgentSchemaCollection {
    const fields = this.fields.get(name);

    return {
      actions: this.actionEndpoints[name] ?? Object.create(null),
      primaryKeys: this.primaryKeys.get(name) ?? [],
      relation: relation => {
        const field = fields?.get(relation);

        return field ? relationTargetOf(field) : null;
      },
      displayName: field => fields?.get(field)?.displayName,
    };
  }
}

const schemas = new WeakMap<readonly SchemaCollection[], AgentSchema>();

export default function agentSchemaOf(collections: readonly SchemaCollection[]): AgentSchema {
  if (!schemas.has(collections)) schemas.set(collections, new AgentSchema(collections));

  return schemas.get(collections);
}
