import type { RawTree, RawTreeBranch, RawTreeLeaf } from './types';
import type ContextVariables from '../utils/context-variables';

import ContextVariablesInjector, {
  contextVariablePattern,
} from '../utils/context-variables-injector';

/** A tag map, or the `{ key, value }` list a signed token carries. */
export type TokenTags = Record<string, unknown> | ReadonlyArray<unknown>;
type TagMap = Record<string, unknown>;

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

function leaves(tree: RawTree | null): RawTreeLeaf[] {
  if (!tree) return [];

  return isBranch(tree) ? tree.conditions.flatMap(leaves) : [tree];
}

function variablesOf(value: unknown): string[] {
  return typeof value === 'string'
    ? [...value.matchAll(contextVariablePattern())].map(([, key]) => key)
    : [];
}

function endUserTagName(variable: string): string | null {
  const key = variable.trim();

  return key.startsWith(`${USER_TAG_PREFIX}${END_USER_TAG_PREFIX}`)
    ? key.substring(USER_TAG_PREFIX.length)
    : null;
}

function isTagEntry(entry: unknown): entry is { key: string; value: unknown } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { key?: unknown }).key === 'string'
  );
}

// A malformed entry is skipped, and a key given two different values is dropped: both read as missing.
export function normalizeTokenTags(tokenTags: TokenTags | undefined): TagMap | undefined {
  if (!Array.isArray(tokenTags)) return tokenTags as TagMap | undefined;

  const tags: TagMap = {};
  const conflicting = new Set<string>();

  tokenTags.filter(isTagEntry).forEach(({ key, value }) => {
    if (Object.prototype.hasOwnProperty.call(tags, key) && tags[key] !== value) {
      conflicting.add(key);
    }

    tags[key] = value;
  });
  conflicting.forEach(key => delete tags[key]);

  return tags;
}

function tokenTagValue(tokenTags: TagMap | undefined, name: string): string | null {
  const value =
    tokenTags && Object.prototype.hasOwnProperty.call(tokenTags, name) && tokenTags[name];

  if (typeof value === 'number' && Number.isFinite(value)) return String(value);

  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function hasEndUserTag(text: string): boolean {
  return variablesOf(text).some(variable => endUserTagName(variable) !== null);
}

export function endUserTagsNamedBy(scope: RawTree): string[] {
  return leaves(scope).flatMap(leaf => variablesOf(leaf.value).map(endUserTagName).filter(Boolean));
}

export function firstMissingEndUserTag(
  scope: RawTree,
  tokenTags: TagMap | undefined,
): string | null {
  return endUserTagsNamedBy(scope).find(name => tokenTagValue(tokenTags, name) === null) ?? null;
}

function injectEndUserLeaf(
  leaf: RawTreeLeaf,
  contextVariables: ContextVariables,
  tokenTags: TagMap,
): RawTreeLeaf {
  if (typeof leaf.value !== 'string') return leaf;

  const resolve = (variable: string) => {
    const name = endUserTagName(variable);

    return name
      ? tokenTagValue(tokenTags, name)
      : ContextVariablesInjector.renderContextVariable(variable, contextVariables);
  };

  // One pass with a replacer function: an endUser value, which the end user may influence, is
  // never read as a replacement pattern nor scanned for further variables.
  const injectInto = (text: string) =>
    text.replace(contextVariablePattern(), (_, variable) => resolve(variable));
  const isListOperator = LIST_OPERATORS.includes(leaf.operator.replace(/_/g, '').toLowerCase());

  if (!isListOperator || !hasEndUserTag(leaf.value)) {
    return { ...leaf, value: injectInto(leaf.value) };
  }

  // Split the list before injecting, so a comma inside an endUser value stays inside its element:
  // the agents split a string list on commas, which would let that value add elements.
  const value = leaf.value.split(LIST_SEPARATOR).flatMap(element => {
    const injected = injectInto(element).trim();

    return hasEndUserTag(element)
      ? [injected]
      : injected.split(LIST_SEPARATOR).map(item => item.trim());
  });

  return { ...leaf, value };
}

export function injectEndUserScope(
  scope: RawTree,
  contextVariables: ContextVariables,
  tokenTags: TagMap,
): RawTree {
  return ContextVariablesInjector.mapFilterLeaves(scope, leaf =>
    injectEndUserLeaf(leaf, contextVariables, tokenTags),
  );
}
