import type { AuditRecorder } from './types/audit-trail';
import type { DataSource } from '@forestadmin/datasource-toolkit';

import { DataSourceDecorator } from '@forestadmin/datasource-toolkit';

import ActionCollectionDecorator from './collection';

export default class ActionDataSourceDecorator extends DataSourceDecorator<ActionCollectionDecorator> {
  readonly recordChange: AuditRecorder;

  constructor(childDataSource: DataSource, recordChange: AuditRecorder) {
    super(childDataSource, ActionCollectionDecorator);
    this.recordChange = recordChange;
  }
}
