import type { DataSource } from '@forestadmin/datasource-toolkit';

import { DataSourceDecorator } from '@forestadmin/datasource-toolkit';

import RenameFieldCollectionDecorator from './collection';

export default class RenameFieldDataSourceDecorator extends DataSourceDecorator<RenameFieldCollectionDecorator> {
  // A collection removed after its fields were renamed can't be reached by name anymore.
  private readonly knownCollections = new Map<string, RenameFieldCollectionDecorator>();

  constructor(childDataSource: DataSource) {
    super(childDataSource, RenameFieldCollectionDecorator);
  }

  override getCollection(name: string): RenameFieldCollectionDecorator {
    const collection = super.getCollection(name);
    this.knownCollections.set(name, collection);

    return collection;
  }

  getExposedName(collectionName: string, fieldName: string): string {
    return this.knownCollections.get(collectionName)?.getExposedName(fieldName) ?? fieldName;
  }
}
