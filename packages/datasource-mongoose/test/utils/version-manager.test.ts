import mongoose, { Schema } from 'mongoose';

import VersionManager from '../../src/utils/version-manager';

describe('VersionManager', () => {
  it('should run on the mongoose major the test run asks for', () => {
    expect(mongoose.version.split('.')[0]).toEqual(process.env.MONGOOSE_MAJOR ?? '8');
  });

  it('should return the ObjectId type name of the installed mongoose version', () => {
    const expected = mongoose.version.startsWith('6.') ? 'ObjectID' : 'ObjectId';

    expect(VersionManager.ObjectIdTypeName).toEqual(expected);
  });

  describe('getEmbeddedSchemaType', () => {
    it('should return a subdocument for an array of subdocuments', () => {
      const field = new Schema({ items: [{ name: String }] }).path('items');

      const embedded = VersionManager.getEmbeddedSchemaType(field);

      expect(VersionManager.isSubDocument(embedded)).toBe(true);
      expect(Object.keys((embedded as unknown as { schema: Schema }).schema.paths)).toContain(
        'name',
      );
    });

    it('should return the item schema type for an array of primitives', () => {
      const field = new Schema({ tags: [String] }).path('tags');

      const embedded = VersionManager.getEmbeddedSchemaType(field);

      expect(VersionManager.isSubDocument(embedded)).toBe(false);
      expect(embedded.instance).toEqual('String');
    });
  });
});
