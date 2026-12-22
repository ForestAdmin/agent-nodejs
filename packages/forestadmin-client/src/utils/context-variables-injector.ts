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

    // One pass, and a replacer function: a value is inserted as it is, so neither a `$` pattern
    // nor a `{{...}}` inside it is expanded again. Tag values can come from a request.
    const resolved = new Map<string, string>();

    return value.replace(contextVariablePattern(), (_, contextVariableKey: string) => {
      if (!resolved.has(contextVariableKey)) {
        resolved.set(contextVariableKey, replaceFunction(contextVariableKey));
      }

      return resolved.get(contextVariableKey);
    }) as unknown as ValueType;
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
