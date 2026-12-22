import type Router from '@koa/router';
import type { Context } from 'koa';

import { CollectionUtils } from '@forestadmin/datasource-toolkit';

import ContextFilterFactory from '../../utils/context-filter-factory';
import IdUtils from '../../utils/id';
import QueryStringParser from '../../utils/query-string';
import RelationRoute from '../relation-route';

export default class ListRelatedRoute extends RelationRoute {
  setupRoutes(router: Router): void {
    router.get(
      `/${this.collectionUrlSlug}/:parentId/relationships/${this.relationUrlSlug}`,
      this.handleListRelated.bind(this),
    );
  }

  public async handleListRelated(context: Context): Promise<void> {
    await this.services.authorization.assertCanBrowse(context, this.foreignCollection.name);
    await this.services.authorization.assertCanExecuteLiveQuerySegment(
      context,
      this.foreignCollection.name,
    );
    await this.services.authorization.assertCanReadQueryFields(context, this.foreignCollection);

    const parentId = IdUtils.unpackId(this.collection.schema, context.params.parentId);
    await this.services.authorization.assertRecordInScope(
      context,
      this.collection,
      context.params.parentId,
    );

    const scope = await this.services.authorization.getScope(this.foreignCollection, context);
    const queryScopes = await this.services.authorization.getQueryRelationScopes(
      context,
      this.foreignCollection,
    );
    const paginatedFilter = ContextFilterFactory.buildPaginated(
      this.foreignCollection,
      context,
      scope,
      undefined,
      queryScopes,
    );

    const projection = await this.services.authorization.redactProjection(
      context,
      this.foreignCollection,
      QueryStringParser.parseProjectionFromHeaderOrQuery(this.foreignCollection, context),
    );

    const caller = QueryStringParser.parseCaller(context);
    const queried = projection.withPks(this.foreignCollection);
    const relationScopes = await this.services.authorization.getRelationScopes(
      context,
      this.foreignCollection,
      queried,
    );
    const records = await relationScopes.redact(
      await CollectionUtils.listRelation(
        this.collection,
        parentId,
        this.relationName,
        caller,
        paginatedFilter,
        relationScopes.withRelatedKeys(queried),
      ),
      queried,
      caller,
    );

    context.response.body = this.services.serializer.serializeWithSearchMetadata(
      this.foreignCollection,
      records,
      paginatedFilter.search,
    );
  }
}
