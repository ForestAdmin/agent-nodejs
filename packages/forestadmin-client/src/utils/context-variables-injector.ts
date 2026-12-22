import type ContextVariables from './context-variables';
import type { RawTree, RawTreeBranch, RawTreeLeaf } from '../permissions/types';

// A fresh regex per call: a shared global one carries its lastIndex from one search to the next.
export function contextVariablePattern(): RegExp {
  return /{{([^}]+)}}/g;
}

export default class ContextVariablesInjector {
  private static isTreeBranch(filter: RawTree): filter is RawTreeBranch {
    return 'aggregator' in filter;
  }

  public static mapFilterLeaves(
    filter: RawTree | null,
    mapLeaf: (leaf: RawTreeLeaf) => RawTree,
  ): RawTree | null {
    if (!filter) return null;

    if (ContextVariablesInjector.isTreeBranch(filter)) {
      return {
        ...filter,
        conditions: filter.conditions.map(condition =>
          ContextVariablesInjector.mapFilterLeaves(condition, mapLeaf),
        ),
      };
    }

    return mapLeaf(filter);
  }

  public static injectContextInValueCustom<ValueType>(
    value: ValueType,
    replaceFunction: (contextVariableName: string) => string,
  ) {
    if (typeof value !== 'string') {
      return value;
    }

    let valueWithContextVariablesInjected: string = value;
    const regex = contextVariablePattern();
    let match = regex.exec(value);
    const encounteredVariables = [];

    while (match) {
      const contextVariableKey = match[1];

      if (!encounteredVariables.includes(contextVariableKey)) {
        valueWithContextVariablesInjected = valueWithContextVariablesInjected.replace(
          new RegExp(`{{${contextVariableKey}}}`, 'g'),
          replaceFunction(contextVariableKey),
        );
      }

      encounteredVariables.push(contextVariableKey);
      match = regex.exec(value);
    }

    return valueWithContextVariablesInjected as unknown as ValueType;
  }

  public static injectContextInValue<ValueType>(
    value: ValueType,
    contextVariables: ContextVariables,
  ): ValueType {
    return this.injectContextInValueCustom(value, contextVariableKey =>
      this.renderContextVariable(contextVariableKey, contextVariables),
    );
  }

  public static renderContextVariable(
    contextVariableKey: string,
    contextVariables: ContextVariables,
  ): string {
    return String(contextVariables.getValue(contextVariableKey));
  }

  public static injectContextInFilter(
    filter: RawTree | null,
    contextVariables: ContextVariables,
  ): RawTree | null {
    return this.mapFilterLeaves(filter, leaf => ({
      ...leaf,
      value: this.injectContextInValue(leaf.value, contextVariables),
    }));
  }
}
