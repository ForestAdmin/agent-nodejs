import type { AuditRecord, AuditTimelineQuery } from '../../audit-trail';
import type { ForestAdminHttpDriverServices } from '../../services';
import type { AgentOptionsWithDefaults } from '../../types';
import type RelationScopes from '../../utils/relation-scopes';
import type { Caller, Collection, DataSource } from '@forestadmin/datasource-toolkit';
import type Router from '@koa/router';
import type { Context } from 'koa';

import { matchesServedValues } from '../../audit-trail';
import withholdHiddenKeys, { searchedInStore } from '../../audit-trail/hidden-keys';
import {
  parseDateBoundary,
  parseOperations,
  parsePageSize,
  parseSearch,
  parseUserIds,
} from '../../audit-trail/query-params';
import { RouteType } from '../../types';
import QueryStringParser from '../../utils/query-string';
import BaseRoute from '../base-route';

const SCAN_BATCH_SIZE = 500;

type Order = 'asc' | 'desc';
type Cursor = { before?: string; after?: string; excludeIds: number[] };

export default class AuditTrailTimelineRoute extends BaseRoute {
  readonly type = RouteType.PrivateRoute;

  private readonly dataSource: DataSource;
  private allCollections?: Collection[];

  constructor(
    services: ForestAdminHttpDriverServices,
    options: AgentOptionsWithDefaults,
    dataSource: DataSource,
  ) {
    super(services, options);
    this.dataSource = dataSource;
  }

  setupRoutes(router: Router): void {
    router.get('/_audit-trail', this.handleTimeline.bind(this));
  }

  public async handleTimeline(context: Context): Promise<void> {
    const query = context.request.query as Record<string, unknown>;
    const timezone = query.timezone?.toString() || 'UTC';
    const limit = parsePageSize(query['page[size]']?.toString());
    const order: Order = query.sort?.toString() === 'timestamp' ? 'asc' : 'desc';
    const cursor = AuditTrailTimelineRoute.parseCursor(context, order);

    // Parsed before the permission sweep so a malformed filter reads as a 400 whatever the caller
    // is allowed to see.
    const filters = {
      userIds: parseUserIds(query.userIds?.toString()),
      operations: parseOperations(query.operations?.toString()),
      startTimestamp: parseDateBoundary(query.startDate?.toString(), timezone, 'start'),
      endTimestamp: parseDateBoundary(query.endDate?.toString(), timezone, 'end'),
      search: parseSearch(query.search?.toString()),
    };

    const collections = await this.readableCollections(context);
    const { store } = this.options.auditTrail;
    const caller = QueryStringParser.parseCaller(context, { defaultTimezone: 'UTC' });
    const keyScopes = await this.historyScopesOf(collections, context);
    const { search, ...filtersOnRows } = filters;
    const searchesHiddenKeys = Boolean(search && keyScopes.size);

    // Authors on the first page only, like the per-record route and Forest's activity-logs route:
    // they do not change along the walk, and later pages omit the key rather than send `[]`.
    // One row over the page: the only way to know whether a further page exists without a count.
    const [fetched, availableUsers] = await Promise.all([
      collections.length
        ? this.listServed(
            { ...filters, ...cursor, order, collections, limit: limit + 1 },
            { caller, keyScopes, order, scansServedValues: searchesHiddenKeys },
          )
        : [],
      // Those of a search would tell whether a key left out of the rows holds the term: the list
      // is then the one without the search.
      !cursor.before && !cursor.after && store.listTimelineUsers
        ? store.listTimelineUsers({
            ...(searchesHiddenKeys ? filtersOnRows : filters),
            collections,
          })
        : undefined,
    ]);
    const page = fetched.slice(0, limit);

    context.response.body = {
      data: page,
      meta: {
        cursor:
          fetched.length > limit ? AuditTrailTimelineRoute.nextCursor(page, cursor, order) : null,
        ...(availableUsers && { availableUsers }),
      },
    };
  }

  /** The collections holding keys this caller may not see, with the scopes hiding them. */
  private async historyScopesOf(
    names: string[],
    context: Context,
  ): Promise<Map<string, RelationScopes>> {
    const scopes = await Promise.all(
      names.map(
        async (name): Promise<[string, RelationScopes]> => [
          name,
          await this.services.authorization.getHistoryScopes(
            context,
            this.allCollections.find(collection => collection.name === name),
          ),
        ],
      ),
    );

    return new Map(scopes.filter(([, { hidesCapturedValues }]) => hidesCapturedValues));
  }

  // The store matches a search on the values as captured. A row matching only by a key left out of
  // what is served is dropped, and the walk goes on until the page is full or the rows run out.
  private async listServed(
    query: AuditTimelineQuery,
    {
      caller,
      keyScopes,
      order,
      scansServedValues,
    }: {
      caller: Caller;
      keyScopes: Map<string, RelationScopes>;
      order: Order;
      scansServedValues: boolean;
    },
  ): Promise<AuditRecord[]> {
    const { store } = this.options.auditTrail;

    const withhold = async (rows: AuditRecord[]) => {
      const served = new Map<AuditRecord, AuditRecord>();
      await Promise.all(
        [...keyScopes].map(async ([name, scopes]) => {
          const own = rows.filter(({ collection }) => collection === name);
          const withheld = await withholdHiddenKeys(own, scopes, caller);
          own.forEach((row, index) => served.set(row, withheld[index]));
        }),
      );

      return rows.map(row => served.get(row) ?? row);
    };

    if (!scansServedValues) return withhold(await store.listTimeline(query));

    const matched: AuditRecord[] = [];
    const now = new Date().toISOString();
    // So that rows written meanwhile cannot keep an oldest-first walk going.
    const endTimestamp = order === 'asc' && !(query.endTimestamp < now) ? now : query.endTimestamp;
    let cursor: Cursor | null = {
      before: query.before,
      after: query.after,
      excludeIds: query.excludeIds,
    };

    while (cursor && matched.length < query.limit) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await store.listTimeline({
        ...query,
        ...cursor,
        endTimestamp,
        search: searchedInStore(query.search),
        limit: SCAN_BATCH_SIZE,
      });
      // eslint-disable-next-line no-await-in-loop
      const served = await withhold(rows);
      matched.push(...served.filter(row => matchesServedValues(row, { search: query.search })));
      cursor =
        rows.length === SCAN_BATCH_SIZE
          ? AuditTrailTimelineRoute.nextCursor(rows, cursor, order)
          : null;
    }

    return matched.slice(0, query.limit);
  }

  // Collections whose rows this caller may see at all. A record-level permission scope can't be evaluated
  // across a whole timeline without fetching every record it mentions, so a collection the caller
  // only sees through a permission scope is left out entirely rather than surfaced unfiltered: the row alone
  // would reveal that a record it cannot read exists and was touched.
  private async readableCollections(context: Context): Promise<string[]> {
    this.allCollections ??= this.dataSource.collections;
    const names = await Promise.all(
      this.allCollections.map(async collection => {
        const readable = await this.services.authorization.canRead(context, collection.name);

        if (!readable) return null;

        return (await this.services.authorization.getScope(collection, context))
          ? null
          : collection.name;
      }),
    );

    return names.filter(Boolean);
  }

  // `before` (`after` on an oldest-first walk) is an inclusive bound, so the rows sharing the last
  // row's timestamp are carried over as `excludeIds` rather than being skipped — that is what keeps
  // a tie from falling between two pages. When the previous page ended on the same timestamp its exclusions still apply, so a
  // timestamp holding more rows than fit on one page walks forward instead of looping.
  //
  // Null when that walk makes no progress. Staying on the same timestamp must add at least the last
  // row's id to the exclusions; if it doesn't, the ids this page named are not the ones the store
  // matched and the next page would repeat this one forever. The one way that happens today is an
  // id past 2^53, which `fromRow` rounds on its way through `Number()` — an audit table would need
  // ~9e15 rows to reach it. Ending the walk is the safe answer at that point; the upgrade, if such
  // a table ever exists, is to carry the id as a string through `AuditRecord`, the cursor and the
  // SQL binding.
  private static nextCursor(page: AuditRecord[], previous: Cursor, order: Order): Cursor | null {
    const bound = order === 'asc' ? 'after' : 'before';
    const last = page[page.length - 1];
    const sameBoundary = previous[bound] === last.timestamp;
    const carried = sameBoundary ? previous.excludeIds : [];
    const tied = page.filter(row => row.timestamp === last.timestamp).map(row => row.id);
    const excludeIds = [...new Set([...carried, ...tied])];

    if (sameBoundary && excludeIds.length === carried.length) return null;

    return { [bound]: last.timestamp, excludeIds };
  }

  private static parseCursor(context: Context, order: Order): Cursor {
    const query = context.request.query as Record<string, unknown>;
    const bound =
      order === 'asc'
        ? { after: parseDateBoundary(query.after?.toString(), 'UTC', 'start') }
        : { before: parseDateBoundary(query.before?.toString(), 'UTC', 'end') };
    const excludeIds = (query.excludeIds?.toString() ?? '')
      .split(',')
      .map(token => token.trim())
      .filter(token => /^\d+$/.test(token))
      .map(token => Number.parseInt(token, 10));

    return { ...bound, excludeIds };
  }
}
