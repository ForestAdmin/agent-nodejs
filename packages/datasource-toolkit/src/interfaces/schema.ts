import type { DateOperation } from './query/aggregation';
import type { Operator } from './query/condition-tree/nodes/operators';

export type AggregationCapabilities = {
  supportGroups: boolean;
  supportedDateOperations: Set<DateOperation>;
};

export type ActionScope = 'Single' | 'Bulk' | 'Global';

export type ActionSchema = {
  scope: ActionScope;
  generateFile?: boolean;
  staticForm?: boolean;
  description?: string;
  submitButtonLabel?: string;
  pendingRefreshInterval?: number;
};

export type DataSourceDatabase = { type: string; name: string | null };

export type DataSourceSchema = {
  charts: string[];
  databases?: DataSourceDatabase[];
};

export type CollectionSchema = {
  actions: { [actionName: string]: ActionSchema };
  charts: string[];
  countable: boolean;
  fields: { [fieldName: string]: FieldSchema };
  searchable: boolean;
  segments: string[];
  aggregationCapabilities?: AggregationCapabilities;
};

export type RelationSchema = ManyToOneSchema | OneToManySchema | OneToOneSchema | ManyToManySchema;
export type FieldSchema = ColumnSchema | RelationSchema;

export type ColumnSchemaValidation = Array<{ operator: Operator; value?: unknown }>;

/**
 * Where, inside the value of a column, keys of the records of another collection sit. `path` lists
 * the property names leading to them, `*` standing for every entry of a map and `**` for any number
 * of names, none included. Lists are crossed without being named, and an empty path is the value
 * itself. Where a place has several, its key belongs to one of them, but a foreign key belongs to all
 * of those its relations lead to. `kindFields` are the properties telling the kind of the objects that
 * hold it, when others of their kinds do not: a datasource may drop the key with the kind. `depth` is
 * how many names, at the end of `path`, lead from such an object to the key.
 */
export type ColumnReference = {
  path: string[];
  foreignCollection: string;
  foreignKeyTarget: string;
  isForeignKey?: boolean;
  kindFields?: Array<{ name: string; depth: number }>;
};

/**
 * The column a value is imported from, and the to-one relations that lead to it, in order: none
 * when it is a column of the same collection.
 */
export type ColumnImport = {
  relations: Array<(ManyToOneSchema | OneToOneSchema) & { name: string }>;
  column: string;
};

export type ColumnSchema = {
  columnType: ColumnType;
  filterOperators?: Set<Operator>;
  defaultValue?: unknown;
  enumValues?: string[];
  isGroupable?: boolean;
  isPrimaryKey?: boolean;
  isReadOnly?: boolean;
  isSortable?: boolean;
  allowNull?: boolean;
  references?: ColumnReference[];
  importedFrom?: ColumnImport;
  type: 'Column';
  validation?: ColumnSchemaValidation;
};

export type ManyToOneSchema = {
  foreignCollection: string;
  foreignKey: string;
  foreignKeyTarget: string;
  isFilterable?: boolean;
  type: 'ManyToOne';
};

export type OneToManySchema = {
  foreignCollection: string;
  originKey: string;
  originKeyTarget: string;
  type: 'OneToMany';
};

export type OneToOneSchema = {
  foreignCollection: string;
  originKey: string;
  originKeyTarget: string;
  isFilterable?: boolean;
  type: 'OneToOne';
};

export type ManyToManySchema = {
  throughCollection: string;
  foreignCollection: string;
  foreignKey: string;
  foreignKeyTarget: string;
  originKey: string;
  originKeyTarget: string;
  type: 'ManyToMany';
};

export type NestedEnumColumnType = { type: 'Enum'; enumValues: string[] };

export type ColumnType =
  | PrimitiveTypes
  | { [key: string]: ColumnType | NestedEnumColumnType }
  | [ColumnType];

export type PrimitiveTypes =
  | 'Boolean'
  | 'Binary'
  | 'Date'
  | 'Dateonly'
  | 'Enum'
  | 'Json'
  | 'Number'
  | 'Point'
  | 'String'
  | 'Time'
  | 'Timeonly' // Deprecated. Use Time
  | 'Uuid';

export type FieldTypes = 'Column' | 'ManyToOne' | 'OneToOne' | 'OneToMany' | 'ManyToMany';
