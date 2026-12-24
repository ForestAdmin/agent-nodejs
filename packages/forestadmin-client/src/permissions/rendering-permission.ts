import type { TokenTags } from './end-user-scope';
import type { CollectionRenderingPermissionV4, RawTree, Team, UserPermissionV4 } from './types';
import type UserPermissionService from './user-permission';
import type { Chart, QueryChart } from '../charts/types';
import type { ForestAdminClientOptionsWithDefaults, ForestAdminServerInterface } from '../types';

import {
  endUserTagsNamedBy,
  firstMissingEndUserTag,
  injectEndUserScope,
  matchNone,
  normalizeTokenTags,
} from './end-user-scope';
import { hashChartRequest, hashServerCharts } from './hash-chart';
import isSegmentQueryAllowedOnConnection from './is-segment-query-allowed-on-connection';
import isSegmentQueryAllowed from './is-segment-query-authorized';
import { PermissionLevel } from './types';
import verifySQLQuery from './verify-sql-query';
import ContextVariables from '../utils/context-variables';
import ContextVariablesInjector from '../utils/context-variables-injector';
import RefetchThrottle from '../utils/refetch-throttle';
import TTLCache from '../utils/ttl-cache';

export type RenderingPermission = {
  team: Team;
  collections: Record<string, CollectionRenderingPermissionV4>;
  charts: Set<string>;
};

export default class RenderingPermissionService {
  private readonly permissionsByRendering: TTLCache<RenderingPermission>;
  private readonly refetchThrottle = new RefetchThrottle();
  private readonly forcedRefetches = new Map<string, Promise<void>>();

  constructor(
    private readonly options: ForestAdminClientOptionsWithDefaults,
    private readonly userPermissions: UserPermissionService,
    private readonly forestAdminServerInterface: ForestAdminServerInterface,
  ) {
    this.permissionsByRendering = new TTLCache(
      async renderingId => this.loadPermissions(Number(renderingId)),
      this.options.permissionsCacheDurationInSeconds * 1000,
    );
  }

  public async getScope({
    renderingId,
    collectionName,
    userId,
    tokenTags,
  }: {
    renderingId: number | string;
    collectionName: string;
    userId: number | string;
    tokenTags?: TokenTags;
  }): Promise<RawTree> {
    return this.getScopeOrRetry({
      renderingId,
      collectionName,
      userId,
      tokenTags: normalizeTokenTags(tokenTags),
      // Only allow retry when not using server events
      allowRetry: !this.options.instantCacheRefresh,
    });
  }

  private async getScopeOrRetry({
    renderingId,
    collectionName,
    userId,
    tokenTags,
    allowRetry,
  }: {
    renderingId: number | string;
    collectionName: string;
    userId: number | string;
    tokenTags?: Record<string, unknown>;
    allowRetry: boolean;
  }): Promise<RawTree> {
    const [permissions, userInfo] = await Promise.all([
      this.permissionsByRendering.fetch(`${renderingId}`),
      this.userPermissions.getUserInfo(userId),
    ]);

    const collectionPermissions = permissions?.collections?.[collectionName];

    if (!collectionPermissions) {
      if (allowRetry) {
        this.tryForceRefetch(renderingId, `scope:${collectionName}`);

        return this.getScopeOrRetry({
          renderingId,
          collectionName,
          userId,
          tokenTags,
          allowRetry: false,
        });
      }

      return null;
    }

    const { scope } = collectionPermissions;
    const contextVariables = new ContextVariables({ team: permissions.team, user: userInfo });

    if (!scope || endUserTagsNamedBy(scope).length === 0) {
      return ContextVariablesInjector.injectContextInFilter(scope, contextVariables);
    }

    const missingTag = firstMissingEndUserTag(scope, tokenTags);

    if (missingTag) {
      this.options.logger(
        'Debug',
        `Scope of ${collectionName} on rendering ${renderingId} matches no record: the token carries no ${missingTag} tag, or a blank one`,
      );

      return matchNone();
    }

    return injectEndUserScope(scope, contextVariables, tokenTags);
  }

  public async scopeAppliesToRelatedRecords({
    renderingId,
    collectionName,
  }: {
    renderingId: number | string;
    collectionName: string;
  }): Promise<boolean> {
    const permissions = await this.permissionsByRendering.fetch(`${renderingId}`);

    return permissions?.collections?.[collectionName]?.appliesToRelatedRecords === true;
  }

  public async canExecuteSegmentQuery({
    renderingId,
    collectionName,
    segmentQuery,
    connectionName,
    userId,
  }: {
    renderingId: number | string;
    collectionName: string;
    segmentQuery: string;
    connectionName?: string;
    userId: number;
  }): Promise<boolean> {
    return (
      (await this.canExecuteSegmentQueryOrRetry({
        renderingId,
        collectionName,
        segmentQuery,
        connectionName,
        userId,
        // Only allow retry when not using server events
        allowRetry: !this.options.instantCacheRefresh,
      })) && verifySQLQuery(segmentQuery)
    );
  }

  private async canExecuteSegmentQueryOrRetry({
    renderingId,
    collectionName,
    segmentQuery,
    connectionName,
    allowRetry,
    userId,
  }: {
    renderingId: number | string;
    collectionName: string;
    segmentQuery: string;
    connectionName?: string;
    allowRetry: boolean;
    userId: number;
  }): Promise<boolean> {
    const [userInfo, permissions] = await Promise.all([
      this.userPermissions.getUserInfo(userId),
      this.permissionsByRendering.fetch(`${renderingId}`),
    ]);

    if (
      [PermissionLevel.Admin, PermissionLevel.Developer, PermissionLevel.Editor].includes(
        userInfo?.permissionLevel,
      )
    ) {
      this.options.logger(
        'Debug',
        `User ${userId} can retrieve SQL segment on rendering ${renderingId}`,
      );

      return true;
    }

    const collectionPermissions = permissions?.collections?.[collectionName];

    if (
      !collectionPermissions ||
      (connectionName &&
        !isSegmentQueryAllowedOnConnection(collectionPermissions, segmentQuery, connectionName)) ||
      !isSegmentQueryAllowed(segmentQuery, collectionPermissions.segments)
    ) {
      if (allowRetry) {
        this.tryForceRefetch(renderingId, `segment:${collectionName}`);

        return this.canExecuteSegmentQueryOrRetry({
          renderingId,
          collectionName,
          segmentQuery,
          connectionName,
          userId,
          allowRetry: false,
        });
      }

      this.options.logger(
        'Debug',
        `User ${userId} cannot retrieve SQL segment on rendering ${renderingId}`,
      );

      return false;
    }

    this.options.logger(
      'Debug',
      `User ${userId} can retrieve SQL segment on rendering ${renderingId}`,
    );

    return true;
  }

  private async loadPermissions(renderingId: number): Promise<RenderingPermission> {
    this.options.logger('Debug', `Loading rendering permissions for rendering ${renderingId}`);

    const rawPermissions = await this.forestAdminServerInterface.getRenderingPermissions(
      renderingId,
      this.options,
    );
    const charts = hashServerCharts(rawPermissions.stats);

    return {
      team: rawPermissions.team,
      collections: rawPermissions.collections,
      charts,
    };
  }

  private isQueryChart(chartRequest: Chart): chartRequest is QueryChart {
    return 'query' in chartRequest;
  }

  public async canExecuteChart({
    renderingId,
    chartRequest,
    userId,
  }: {
    renderingId: number | string;
    chartRequest: Chart;
    userId: number | string;
  }): Promise<boolean> {
    const chartHash = hashChartRequest(chartRequest);

    return (
      (await this.canRetrieveChartHashOrRetry({
        renderingId,
        chartHash,
        userId,
        // Only allow retry when not using server events
        allowRetry: !this.options.instantCacheRefresh,
      })) &&
      (!this.isQueryChart(chartRequest) || verifySQLQuery(chartRequest.query))
    );
  }

  private async canRetrieveChartHashOrRetry({
    renderingId,
    userId,
    chartHash,
    allowRetry,
  }: {
    renderingId: number | string;
    userId: number | string;
    chartHash: string;
    allowRetry: boolean;
  }): Promise<boolean> {
    const [userInfo, permissions] = await Promise.all([
      this.userPermissions.getUserInfo(userId),
      this.permissionsByRendering.fetch(`${renderingId}`),
    ]);

    if (
      [PermissionLevel.Admin, PermissionLevel.Developer, PermissionLevel.Editor].includes(
        userInfo?.permissionLevel,
      ) ||
      permissions.charts.has(chartHash)
    ) {
      this.options.logger('Debug', `User ${userId} can retrieve chart on rendering ${renderingId}`);

      return true;
    }

    if (allowRetry) {
      this.tryForceRefetch(renderingId, 'chart');

      if (this.refetchThrottle.tryAcquire(`${renderingId}:users`)) {
        this.userPermissions.invalidateCache();
      }

      return this.canRetrieveChartHashOrRetry({
        renderingId,
        userId,
        chartHash,
        allowRetry: false,
      });
    }

    this.options.logger(
      'Debug',
      `User ${userId} cannot retrieve chart on rendering ${renderingId}`,
    );

    return false;
  }

  private tryForceRefetch(renderingId: number | string, check: string): void {
    const key = `${renderingId}`;

    if (this.forcedRefetches.has(key) || !this.refetchThrottle.tryAcquire(`${key}:${check}`)) {
      return;
    }

    const done = () => {
      this.forcedRefetches.delete(key);
    };

    this.invalidateCache(renderingId);
    this.forcedRefetches.set(key, this.permissionsByRendering.fetch(key).then(done, done));
  }

  public invalidateCache(renderingId: number | string) {
    this.options.logger(
      'Debug',
      `Invalidating rendering permissions cache for rendering ${renderingId}`,
    );

    this.permissionsByRendering.delete(`${renderingId}`);
  }

  public invalidateAllCache() {
    this.options.logger('Debug', `Invalidating rendering permissions cache for all renderings`);

    this.permissionsByRendering.clear();
  }

  public async getUser(userId: number | string): Promise<UserPermissionV4> {
    return this.userPermissions.getUserInfo(userId);
  }

  public async getTeam(renderingId: number | string): Promise<Team> {
    const permissions = await this.permissionsByRendering.fetch(`${renderingId}`);

    return permissions.team;
  }
}
