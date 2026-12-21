import type { Schema, SchemaType } from 'mongoose';

import mongoose from 'mongoose';

import isSchemaType from './schema/is-schema-type';

export default class VersionManager {
  static readonly ObjectIdTypeName = new mongoose.Schema.Types.ObjectId('_id').instance;

  public static isSubDocument(field): field is Schema.Types.Subdocument {
    return (
      field?.name === 'EmbeddedDocument' ||
      field?.constructor?.name === 'SubdocumentPath' ||
      ((field?.instance === 'Embedded' || field?.instance === 'DocumentArrayElement') &&
        isSchemaType(field))
    );
  }

  public static isSubDocumentArray(field): field is Schema.Types.DocumentArray {
    return (
      (field?.instance === 'Array' || field?.instance === 'DocumentArray') && isSchemaType(field)
    );
  }

  public static getEmbeddedSchemaType(field: SchemaType): SchemaType {
    const arrayField = field as SchemaType & {
      embeddedSchemaType?: SchemaType;
      caster?: SchemaType;
    };

    return arrayField.embeddedSchemaType ?? arrayField.caster;
  }
}
