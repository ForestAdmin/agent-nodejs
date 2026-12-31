import type { Caller, RecordData } from '@forestadmin/datasource-toolkit';
import type Router from '@koa/router';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  Filter,
  Projection,
  ProjectionFactory,
  RecordValidator,
  SchemaUtils,
} from '@forestadmin/datasource-toolkit';

import { withoutUnchangedHolders } from '../../utils/hidden-keys';
import IdUtils from '../../utils/id';
import QueryStringParser from '../../utils/query-string';
import CollectionRoute from '../collection-route';

export default class UpdateRoute extends CollectionRoute {
  setupRoutes(router: Router): void {
    router.put(`/${this.collectionUrlSlug}/:id`, this.handleUpdate.bind(this));
  }

  public async handleUpdate(context: Context): Promise<void> {
    await this.services.authorization.assertCanEdit(context, this.collection.name);

    // Build caller
    const caller = QueryStringParser.parseCaller(context);

    // Build filter
    const id = IdUtils.unpackId(this.collection.schema, context.params.id);
    const conditionTree = ConditionTreeFactory.intersect(
      ConditionTreeFactory.matchIds(this.collection.schema, [id]),
      await this.services.authorization.getScope(this.collection, context),
    );

    // Deserialize the record.
    const filter = new Filter({ conditionTree });
    const sent = this.deserializeForUpdate(context.request.body);
    // An empty foreign key unlinks a record: one served so must be left out before imports are read.
    const record = await this.services.authorization.withoutHiddenImports(
      context,
      this.collection,
      await this.withoutUnchanged('foreignKeys', context, caller, filter, sent),
      caller,
      filter,
    );

    // Perform the update and return the updated record.
    if (Object.keys(record).length || !Object.keys(sent).length) {
      const edited = await this.withoutUnchanged(
        'fieldsHoldingHiddenKeys',
        context,
        caller,
        filter,
        record,
      );

      if (Object.keys(edited).length || !Object.keys(record).length) {
        await this.collection.update(caller, filter, edited);
      }
    }

    const projection = await this.services.authorization.redactProjection(
      context,
      this.collection,
      { projection: ProjectionFactory.all(this.collection), namedByCaller: false },
    );
    const relationScopes = await this.services.authorization.getRelationScopes(
      context,
      this.collection,
      projection,
    );
    const [updateResult] = await relationScopes.redact(
      await this.collection.list(
        caller,
        new Filter({ conditionTree }),
        relationScopes.withRelatedKeys(projection),
      ),
      projection,
      caller,
    );

    context.response.body = this.services.serializer.serialize(this.collection, updateResult);
  }

  /** Columns are saved whole: those that may hold keys the user was not served are read first. */
  private async withoutUnchanged(
    compared: 'foreignKeys' | 'fieldsHoldingHiddenKeys',
    context: Context,
    caller: Caller,
    filter: Filter,
    record: RecordData,
  ): Promise<RecordData> {
    const columns = new Projection(...Object.keys(record));
    const scopes = await this.services.authorization.getRelationScopes(
      context,
      this.collection,
      columns,
    );
    const holding = new Projection(...scopes[compared].filter(name => name in record));
    if (!holding.length) return record;

    const [stored] = await this.collection.list(caller, filter, scopes.withRelatedKeys(holding));
    if (!stored) return record;

    const [served] = await scopes.redact([stored], holding, caller);

    // Only the columns asked for: the keys read along with them are not in what is served.
    return withoutUnchangedHolders(record, holding.apply([stored])[0], served);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private deserializeForUpdate(body: any): RecordData {
    // We could update both relationships and attributes in the same request as ember-data
    // provides all needed information in the request body.

    // However, the frontend is making a second request to update relationships (not sure why)
    // so we purposely ignore the relationships in this request.
    if ('relationships' in body.data) {
      delete body.data.relationships;
    }

    // Deserialize the record.
    const record = this.services.serializer.deserialize(this.collection, body);

    // Validate the record.
    RecordValidator.validate(this.collection, record);

    // The deserializer will set the primary keys reading the JSON-API field `data.id`, regardless
    // of it being present in the attributes or not.

    // This is a no-op in most cases (as we'll be setting the primary key to the same value it
    // had), but can lead to errors when the primary key is read-only.
    for (const name of SchemaUtils.getPrimaryKeys(this.collection.schema)) {
      if (record[name] !== undefined && body.data.attributes[name] === undefined) {
        delete record[name];
      }
    }

    return record;
  }
}
