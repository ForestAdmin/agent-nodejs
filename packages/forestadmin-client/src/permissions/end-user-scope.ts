import type { RawTree, RawTreeBranch, RawTreeLeaf } from './types';
import type ContextVariables from '../utils/context-variables';

export type TokenTags = Record<string, unknown>;

const VARIABLE = /{{([^}]+)}}/g;
const USER_TAG_PREFIX = 'currentUser.tags.';
const END_USER_TAG_PREFIX = 'endUser.';
const LIST_SEPARATOR = ',';
const LIST_OPERATORS = ['in', 'notin', 'includesall', 'includesnone'];

export function matchNone(): RawTree {
  return { aggregator: 'or', conditions: [] };
}

function isBranch(tree: RawTree): tree is RawTreeBranch {
  return 'aggregator' in tree;
}

function leaves(tree: RawTree): RawTreeLeaf[] {
  return isBranch(tree) ? tree.conditions.flatMap(leaves) : [tree];
}

function variablesOf(value: unknown): string[] {
  return typeof value === 'string' ? [...value.matchAll(VARIABLE)].map(([, key]) => key) : [];
}

function endUserTagName(variable: string): string | null {
  const key = variable.trim();

  return key.startsWith(`${USER_TAG_PREFIX}${END_USER_TAG_PREFIX}`)
    ? key.substring(USER_TAG_PREFIX.length)
    : null;
}

function tokenTagValue(tokenTags: TokenTags | undefined, name: string): string | null {
  const value =
    tokenTags && Object.prototype.hasOwnProperty.call(tokenTags, name) && tokenTags[name];

  if (typeof value === 'number' && Number.isFinite(value)) return String(value);

  return typeof value === 'string' && value !== '' ? value : null;
}

function hasEndUserTag(text: string): boolean {
  return variablesOf(text).some(variable => endUserTagName(variable) !== null);
}

export function endUserTagsNamedBy(scope: RawTree): string[] {
  return leaves(scope).flatMap(leaf => variablesOf(leaf.value).map(endUserTagName).filter(Boolean));
}

export function firstMissingEndUserTag(
  scope: RawTree,
  tokenTags: TokenTags | undefined,
): string | null {
  return endUserTagsNamedBy(scope).find(name => tokenTagValue(tokenTags, name) === null) ?? null;
}

// One pass with a replacer function: an endUser value, which the end user may influence, is
// never read as a replacement pattern nor scanned for further variables.
export function injectEndUserScope(
  scope: RawTree,
  contextVariables: ContextVariables,
  tokenTags: TokenTags,
): RawTree {
  if (isBranch(scope)) {
    return {
      ...scope,
      conditions: scope.conditions.map(condition =>
        injectEndUserScope(condition, contextVariables, tokenTags),
      ),
    };
  }

  if (typeof scope.value !== 'string') return scope;

  const resolve = (variable: string) => {
    const name = endUserTagName(variable);

    return name ? tokenTagValue(tokenTags, name) : String(contextVariables.getValue(variable));
  };

  const injectInto = (text: string) => text.replace(VARIABLE, (_, variable) => resolve(variable));
  const isListOperator = LIST_OPERATORS.includes(scope.operator.replace(/_/g, '').toLowerCase());

  if (!isListOperator || !hasEndUserTag(scope.value)) {
    return { ...scope, value: injectInto(scope.value) };
  }

  // Split the list before injecting, so a comma inside an endUser value stays inside its element:
  // the agents split a string list on commas, which would let that value add elements.
  const value = scope.value.split(LIST_SEPARATOR).flatMap(element => {
    const injected = injectInto(element).trim();

    return hasEndUserTag(element)
      ? [injected]
      : injected.split(LIST_SEPARATOR).map(item => item.trim());
  });

  return { ...scope, value };
}
