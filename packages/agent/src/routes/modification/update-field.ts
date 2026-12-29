import type Router from '@koa/router';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  FieldValidator,
  Filter,
  Projection,
  ValidationError,
} from '@forestadmin/datasource-toolkit';

import { HttpCode } from '../../types';
import {
  restoreHiddenKeysAt,
  saveWithoutNamingHiddenKeys,
  withKeysLeftOut,
} from '../../utils/hidden-keys';
import IdUtils from '../../utils/id';
import QueryStringParser from '../../utils/query-string';
import CollectionRoute from '../collection-route';

export default class UpdateField extends CollectionRoute {
  setupRoutes(router: Router): void {
    router.put(
      `/${this.collectionUrlSlug}/:id/relationships/:field/:index(\\d+)`,
      this.handleUpdate.bind(this),
    );
  }

  public async handleUpdate(context: Context): Promise<void> {
    await this.services.authorization.assertCanEdit(context, this.collection.name);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = context.request.body as any;
    const { field, index, id } = context.params;
    const subRecord = body?.data?.attributes;

    // Validate parameters
    // @fixme At the time of writing this route, the Validator does not support composite types
    FieldValidator.validate(this.collection, field, [{ [field]: [subRecord] }]);

    // Create caller & filter
    const unpackedId = IdUtils.unpackId(this.collection.schema, id);
    const conditionTree = ConditionTreeFactory.intersect(
      ConditionTreeFactory.matchIds(this.collection.schema, [unpackedId]),
      await this.services.authorization.getScope(this.collection, context),
    );

    const caller = QueryStringParser.parseCaller(context);
    const filter = new Filter({ conditionTree });

    await this.services.authorization.withoutHiddenImports(
      context,
      this.collection,
      { [field]: [subRecord] },
      caller,
      filter,
    );

    // Load & check record
    const projection = new Projection(field);
    const scopes = await this.services.authorization.getRelationScopes(
      context,
      this.collection,
      projection,
    );
    const [stored] = await this.collection.list(caller, filter, projection);
    // The place is counted in the list as the user was served it.
    const [served] = await scopes.redact([stored], projection, caller);

    if (index > served[field]?.length) {
      throw new ValidationError(`Field '${field}' is too short`);
    }

    // Update record
    const references = scopes.referencesOf(field);
    const list = restoreHiddenKeysAt(
      field,
      stored[field],
      served[field],
      Number(index),
      withKeysLeftOut(served[field]?.[index], subRecord, references),
      references,
    );
    await saveWithoutNamingHiddenKeys(
      stored,
      served,
      () => references,
      () => this.collection.update(caller, filter, { [field]: list }),
    );

    context.response.status = HttpCode.NoContent;
  }
}
