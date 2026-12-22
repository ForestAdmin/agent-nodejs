/* eslint-disable @typescript-eslint/ban-ts-comment */

import type {
  CollectionChartDefinition,
  CollectionCustomizationContext,
  ComputedDefinition,
} from '../src';
import type { ActionDefinition } from '../src/decorators/actions/types/actions';
import type { WriteDefinition } from '../src/decorators/write/write-replace/types';
import type { ColumnSchema } from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeLeaf,
  Filter,
  MissingFieldError,
  Projection,
  Sort,
} from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import { CollectionCustomizer, DataSourceCustomizer } from '../src';

describe('Builder > Collection', () => {
  const logger = () => {};

  const setup = async () => {
    const dataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'translators',
        schema: factories.collectionSchema.build({
          fields: {
            name: factories.columnSchema.build({
              columnType: 'String',
              filterOperators: new Set(['Equal']),
            }),
            nameInReadOnly: factories.columnSchema.build({
              columnType: 'String',
              isReadOnly: true,
            }),
            authorId: factories.columnSchema.build({
              columnType: 'Number',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'authors',
        schema: factories.collectionSchema.build({
          countable: true,
          fields: {
            translator: factories.oneToOneSchema.build({
              foreignCollection: 'translators',
              originKey: 'authorId',
              originKeyTarget: 'authorId',
            }),
            authorId: factories.columnSchema.uuidPrimaryKey().build({
              filterOperators: new Set(['Equal', 'In']),
            }),
            firstName: factories.columnSchema.build({
              isSortable: true,
              filterOperators: new Set(['Equal']),
            }),
            lastName: factories.columnSchema.build({
              filterOperators: new Set(),
            }),
            binary: factories.columnSchema.build({
              columnType: 'Binary',
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'book_author',
        schema: factories.collectionSchema.build({
          fields: {
            authorFk: factories.columnSchema.uuidPrimaryKey().build({
              filterOperators: new Set(['Equal', 'In']),
            }),
            bookFk: factories.columnSchema.uuidPrimaryKey().build({
              filterOperators: new Set(['Equal', 'In']),
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'books',
        schema: factories.collectionSchema.build({
          fields: {
            bookId: factories.columnSchema.uuidPrimaryKey().build({
              filterOperators: new Set(['Equal', 'In']),
            }),
            title: factories.columnSchema.build({ columnType: 'String' }),
            numberOfPages: factories.columnSchema.build({ columnType: 'Number', allowNull: false }),
            numberOfCoWriter: factories.columnSchema.build({
              columnType: 'Number',
              allowNull: false,
              validation: [{ operator: 'Present' }, { operator: 'LessThan', value: '3' }],
            }),
          },
        }),
      }),
    ]);

    const dsc = new DataSourceCustomizer();
    dsc.addDataSource(() => Promise.resolve(dataSource));

    // @ts-ignore
    const { stack } = dsc;
    const customizer = new CollectionCustomizer(dsc, stack, 'authors');
    const bookCustomizer = new CollectionCustomizer(dsc, stack, 'books');

    return { dsc, customizer, stack, bookCustomizer, dataSource };
  };

  describe('use', () => {
    it('should run the provided code', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.use(async (_, c) => {
        c.disableCount();
      });

      await dsc.getDataSource(logger);

      expect(self.schema.countable).toBeFalsy();
      expect(self).toEqual(customizer);
    });
  });

  describe('disableCount', () => {
    it('should edit the schema', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.disableCount();
      await dsc.getDataSource(logger);

      expect(self.schema.countable).toBeFalsy();
      expect(self).toEqual(customizer);
    });
  });

  describe('disableFieldFiltering', () => {
    it('should remove the operators of the field from the schema', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.disableFieldFiltering('firstName');
      await dsc.getDataSource(logger);

      expect(self.schema.fields.firstName).toEqual(
        expect.objectContaining({ filterOperators: new Set() }),
      );
      expect(self).toEqual(customizer);
    });

    it('should still allow the field to be the key of a custom one to one', async () => {
      const { dsc, customizer, bookCustomizer } = await setup();

      customizer.emulateFieldOperator('firstName', 'In').disableFieldFiltering('firstName');
      bookCustomizer
        .emulateFieldOperator('title', 'In')
        .addOneToOneRelation('myAuthor', 'authors', {
          originKey: 'firstName',
          originKeyTarget: 'title',
        });
      await dsc.getDataSource(logger);

      expect(bookCustomizer.schema.fields.myAuthor).toEqual({
        type: 'OneToOne',
        foreignCollection: 'authors',
        originKey: 'firstName',
        originKeyTarget: 'title',
      });
      expect(customizer.schema.fields.firstName).toEqual(
        expect.objectContaining({ filterOperators: new Set() }),
      );
    });

    it('should throw on a primary key', async () => {
      const { dsc, customizer } = await setup();

      customizer.disableFieldFiltering('authorId');

      await expect(dsc.getDataSource(logger)).rejects.toThrow(
        "Cannot disable filtering on primary key 'authors.authorId'",
      );
    });

    it('should mark a custom one to one as not filterable', async () => {
      const { dsc, customizer, bookCustomizer } = await setup();

      customizer.emulateFieldOperator('firstName', 'In');
      bookCustomizer
        .emulateFieldOperator('title', 'In')
        .addOneToOneRelation('myAuthor', 'authors', {
          originKey: 'firstName',
          originKeyTarget: 'title',
        })
        .disableFieldFiltering('myAuthor');
      await dsc.getDataSource(logger);

      expect(bookCustomizer.schema.fields.myAuthor).toEqual({
        type: 'OneToOne',
        foreignCollection: 'authors',
        originKey: 'firstName',
        originKeyTarget: 'title',
        isFilterable: false,
      });
    });

    it('should still let a code segment filter through a disabled relation', async () => {
      const { dsc, customizer, dataSource } = await setup();
      const segmentTree = new ConditionTreeLeaf('translator:name', 'Equal', 'Jane');

      jest.mocked(dataSource.getCollection('authors').list).mockResolvedValue([]);
      customizer.disableFieldFiltering('translator').addSegment('translatedByJane', segmentTree);
      const authors = (await dsc.getDataSource(logger)).getCollection('authors');

      await authors.list(
        factories.caller.build(),
        factories.filter.build({ segment: 'translatedByJane' }),
        new Projection('authorId'),
      );

      expect(authors.schema.fields.translator).toEqual(
        expect.objectContaining({ isFilterable: false }),
      );
      expect(dataSource.getCollection('authors').list).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ conditionTree: segmentTree, segment: null }),
        expect.anything(),
      );
    });
  });

  describe('disableSearch', () => {
    it('should edit the schema', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.disableSearch();
      await dsc.getDataSource(logger);

      expect(self.schema.searchable).toBeFalsy();
      expect(self).toEqual(customizer);
    });
  });

  describe('renameField', () => {
    it('should throw when renaming with a name including space', async () => {
      const { customizer, dsc } = await setup();

      customizer.renameField('firstName', 'renamed field');

      await expect(() => dsc.getDataSource(logger)).rejects.toThrow(
        `The name of field 'renamed field' you configured on 'authors' must not contain space.` +
          ` Something like 'renamedField' should work has expected.`,
      );
    });

    it('should rename a field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.renameField('firstName', 'renamed');
      const dataSource = await dsc.getDataSource(logger);

      expect(self.schema.fields.renamed).toBeUndefined();
      expect(dataSource.getCollection('authors').schema.fields.renamed).toBeDefined();
      expect(self).toEqual(customizer);
    });
  });

  describe('removeField', () => {
    it('should remove the given fields', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.removeField('firstName', 'lastName');
      const dataSource = await dsc.getDataSource(logger);

      expect(self.schema.fields.firstName).toBeDefined();
      expect(self.schema.fields.lastName).toBeDefined();
      expect(dataSource.getCollection('authors').schema.fields.firstName).toBeUndefined();
      expect(dataSource.getCollection('authors').schema.fields.lastName).toBeUndefined();
      expect(self).toEqual(customizer);
    });
  });

  describe('addAction', () => {
    it('should add an action', async () => {
      const { dsc, customizer } = await setup();

      const actionDefinition: ActionDefinition = { scope: 'Global', execute: () => {} };
      const self = customizer.addAction('action name', actionDefinition);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.action.getCollection('authors').actions['action name']).toStrictEqual(
        actionDefinition,
      );
      expect(self.schema.actions['action name']).toBeDefined();
      expect(self).toEqual(customizer);
    });
  });

  describe('addChart', () => {
    it('should add a chart', async () => {
      const { dsc, customizer } = await setup();

      const chartDefinition: CollectionChartDefinition = (ctx, rb) => rb.value(1);
      const self = customizer.addChart('chart name', chartDefinition);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.chart.getCollection('authors').charts['chart name']).toStrictEqual(
        chartDefinition,
      );
      expect(self.schema.charts).toContain('chart name');
      expect(self).toEqual(customizer);
    });
  });

  describe('addValidation', () => {
    it('should add a validation rule', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addFieldValidation('firstName', 'LongerThan', 5);
      await dsc.getDataSource(logger);

      expect((self.schema.fields.firstName as ColumnSchema).validation).toStrictEqual([
        { operator: 'LongerThan', value: 5 },
      ]);
      expect(self).toEqual(customizer);
    });
  });

  describe('importField', () => {
    it('should throw when importing with a name including space', async () => {
      const { customizer, dsc } = await setup();

      customizer.importField('first name copy', { path: 'firstName' });

      await expect(() => dsc.getDataSource(logger)).rejects.toThrow(
        `The name of field 'first name copy' you configured on 'authors' must not contain space.` +
          ` Something like 'firstNameCopy' should work has expected.`,
      );
    });

    it('should call addField', async () => {
      const { dsc, customizer } = await setup();

      const spy = jest.spyOn(customizer, 'addField');
      const self = customizer.importField('firstNameCopy', { path: 'firstName' });
      await dsc.getDataSource(logger);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('firstNameCopy', {
        columnType: 'String',
        dependencies: ['firstName'],
        getValues: expect.any(Function),
        importedFrom: { relations: [], column: 'firstName' },
      });
      expect(self).toEqual(customizer);

      const { getValues } = spy.mock.calls[0][1];
      expect(
        getValues([{ firstName: 'John' }], null as unknown as CollectionCustomizationContext),
      ).toStrictEqual(['John']);
    });

    it('should call the replaceFieldWriting with the correct path', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.importField('translatorName', { path: 'translator:name' });
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.write.getCollection('authors').handlers.translatorName).toBeDefined();
      expect(self).toEqual(customizer);
    });

    describe('when the field is not writable', () => {
      it('should not call the replaceFieldWriting', async () => {
        const { dsc, customizer } = await setup();

        const self = customizer.importField('translatorName', {
          path: 'translator:nameInReadOnly',
        });
        await dsc.getDataSource(logger);

        // @ts-ignore
        expect(self.stack.write.getCollection('authors').handlers.translatorName).not.toBeDefined();
        expect(self).toEqual(customizer);
      });
    });

    describe('when the "readOnly" option is true', () => {
      it('should not call the replaceFieldWriting', async () => {
        const { dsc, customizer } = await setup();

        const self = customizer.importField('translatorName', {
          path: 'translator:name',
          readonly: true,
        });
        await dsc.getDataSource(logger);

        // @ts-ignore
        expect(self.stack.write.getCollection('authors').handlers.translatorName).not.toBeDefined();
        expect(self).toEqual(customizer);
      });
    });

    describe('when the "readOnly" option is false and the schema doest not allow to write', () => {
      it('should throw an error', async () => {
        const { dsc, customizer } = await setup();
        customizer.importField('translatorName', {
          path: 'translator:nameInReadOnly',
          readonly: false,
        });

        await expect(dsc.getDataSource(logger)).rejects.toThrow(
          'Readonly option should not be false because the field' +
            ' "translator:nameInReadOnly" is not writable',
        );
      });
    });

    describe('when the given field does not exist', () => {
      it('should throw an error', async () => {
        const { dsc, customizer } = await setup();

        customizer.importField('translatorName', { path: 'doesNotExistPath' });
        await expect(dsc.getDataSource(logger)).rejects.toThrow(MissingFieldError);
      });
    });
  });

  describe('addField', () => {
    it('should throw when adding field with a name including space', async () => {
      const { customizer, dsc } = await setup();

      const fieldDefinition: ComputedDefinition = {
        columnType: 'String',
        dependencies: ['firstName'],
        getValues: records => records.map(() => 'aaa'),
      };

      customizer.addField('new field', fieldDefinition);

      await expect(() => dsc.getDataSource(logger)).rejects.toThrow(
        `The name of field 'new field' you configured on 'authors' must not contain space.` +
          ` Something like 'newField' should work has expected.`,
      );
    });

    it('should log a warning when timeonly type is provided', async () => {
      const { customizer, dsc } = await setup();

      const loggerMock = jest.fn();

      const fieldDefinition: ComputedDefinition = {
        columnType: 'Timeonly',
        dependencies: ['firstName'],
        getValues: records => records.map(() => 'aaa'),
      };

      customizer.addField('timeonly_dependency_field', fieldDefinition);

      await expect(dsc.getDataSource(loggerMock)).resolves.not.toThrow();

      expect(loggerMock).toHaveBeenCalledWith(
        'Warn',
        `'Timeonly' is deprecated. Use 'Time' as your columnType instead`,
      );
    });

    it('should log an error when no dependencies are provided', async () => {
      const { customizer, dsc } = await setup();

      const loggerMock = jest.fn();

      // @ts-expect-error
      const fieldDefinition: ComputedDefinition = {
        columnType: 'String',
        getValues: records => records.map(() => 'aaa'),
      };

      customizer.addField('no_dependency_field', fieldDefinition);

      await expect(dsc.getDataSource(loggerMock)).resolves.not.toThrow();

      expect(loggerMock).toHaveBeenCalledWith(
        'Error',
        "Computed field 'authors.no_dependency_field' must have the 'dependencies' parameter defined",
      );
    });

    it('should add a field to early collection', async () => {
      const { dsc, customizer } = await setup();

      const fieldDefinition: ComputedDefinition = {
        columnType: 'String',
        dependencies: ['firstName'],
        getValues: records => records.map(() => 'aaa'),
      };

      const self = customizer.addField('newField', fieldDefinition);
      await dsc.getDataSource(logger);

      expect(self.schema.fields.newField).toBeDefined();
      expect(self).toEqual(customizer);

      // @ts-ignore
      expect(self.stack.lateComputed.getCollection('authors').computeds.newField).not.toBeDefined();

      // @ts-ignore
      const computed = self.stack.earlyComputed.getCollection('authors').computeds.newField;
      expect(computed).toBeDefined();

      expect(
        computed.getValues(
          [{ firstName: 'John' }],
          null as unknown as CollectionCustomizationContext,
        ),
      ).toStrictEqual(['aaa']);
    });

    it('should add a field to late collection', async () => {
      const { dsc, customizer } = await setup();

      // Add a relation to itself on the record
      customizer.addManyToOneRelation('mySelf', 'authors', {
        foreignKey: 'authorId',
        foreignKeyTarget: 'authorId',
      });

      const fieldDefinition: ComputedDefinition = {
        columnType: 'String',
        dependencies: ['firstName', 'mySelf:firstName'],
        getValues: records => records.map(() => 'aaa'),
      };

      const self = customizer.addField('newField', fieldDefinition);
      await dsc.getDataSource(logger);

      expect(self.schema.fields.newField).toBeDefined();
      expect(self).toEqual(customizer);

      expect(
        // @ts-ignore
        self.stack.earlyComputed.getCollection('authors').computeds.newField,
      ).not.toBeDefined();
      // @ts-ignore
      const computed = self.stack.lateComputed.getCollection('authors').computeds.newField;
      expect(computed).toBeDefined();

      expect(
        computed.getValues(
          [{ firstName: 'John' }],
          null as unknown as CollectionCustomizationContext,
        ),
      ).toStrictEqual(['aaa']);
    });
  });

  describe('addExternalRelation', () => {
    it('should call addField', async () => {
      const { dsc, customizer } = await setup();

      const spy = jest.spyOn(customizer, 'addField');
      const self = customizer.addExternalRelation('firstNameCopy', {
        schema: { firstname: 'String', lastName: 'String' },
        listRecords: () => {
          return [{ firstname: 'John', lastName: 'Doe' }];
        },
      });
      await dsc.getDataSource(logger);

      expect(spy).toHaveBeenCalledWith('firstNameCopy', {
        columnType: [{ firstname: 'String', lastName: 'String' }],
        dependencies: ['authorId'],
        getValues: expect.any(Function),
      });
      expect(self).toEqual(customizer);

      const { getValues } = spy.mock.calls[0][1];
      const values = await Promise.all(
        await getValues(
          [{ authorId: 1 }, { authorId: 2 }],
          null as unknown as CollectionCustomizationContext,
        ),
      );
      expect(values).toStrictEqual([
        [{ firstname: 'John', lastName: 'Doe' }],
        [{ firstname: 'John', lastName: 'Doe' }],
      ]);
    });
  });

  describe('relations', () => {
    it('should add a many to one', async () => {
      const { dsc, stack } = await setup();
      const customizer = new CollectionCustomizer(dsc, stack, 'book_author');

      const self = customizer.addManyToOneRelation('myAuthor', 'authors', {
        foreignKey: 'authorFk',
        foreignKeyTarget: 'authorId',
      });
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.relation.getCollection('book_author').relations.myAuthor).toStrictEqual({
        type: 'ManyToOne',
        foreignCollection: 'authors',
        foreignKey: 'authorFk',
        foreignKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myAuthor).toBeDefined();
      expect(self).toEqual(customizer);
    });

    it('should add a one to one', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addOneToOneRelation('myBookAuthor', 'book_author', {
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.relation.getCollection('authors').relations.myBookAuthor).toStrictEqual({
        type: 'OneToOne',
        foreignCollection: 'book_author',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myBookAuthor).toBeDefined();
      expect(self).toEqual(customizer);
    });

    it('should add a one to many', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addOneToManyRelation('myBookAuthors', 'book_author', {
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.relation.getCollection('authors').relations.myBookAuthors).toStrictEqual({
        type: 'OneToMany',
        foreignCollection: 'book_author',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myBookAuthors).toBeDefined();
      expect(self).toEqual(customizer);
    });

    it('should add a many to many', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addManyToManyRelation('myBooks', 'books', 'book_author', {
        foreignKey: 'bookFk',
        foreignKeyTarget: 'bookId',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.relation.getCollection('authors').relations.myBooks).toStrictEqual({
        type: 'ManyToMany',
        foreignCollection: 'books',
        throughCollection: 'book_author',
        foreignKey: 'bookFk',
        foreignKeyTarget: 'bookId',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myBooks).toBeDefined();
      expect(self).toEqual(customizer);
    });

    it('should not allow disableFieldSorting', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addOneToOneRelation('myBookAuthor', 'book_author', {
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });

      customizer.disableFieldSorting('myBookAuthor');

      await expect(() => dsc.getDataSource(logger)).rejects.toThrow(
        new Error(
          "Unexpected field type: 'authors.myBookAuthor' (found 'OneToOne' expected 'Column')",
        ),
      );

      // @ts-ignore
      expect(self.stack.relation.getCollection('authors').relations.myBookAuthor).toStrictEqual({
        type: 'OneToOne',
        foreignCollection: 'book_author',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myBookAuthor).toBeDefined();
      expect(self).toEqual(customizer);
    });

    it('should not allow replaceFieldSorting', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.addOneToOneRelation('myBookAuthor', 'book_author', {
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });

      customizer.replaceFieldSorting('myBookAuthor', []);

      await expect(() => dsc.getDataSource(logger)).rejects.toThrow(
        new Error(
          "Unexpected field type: 'authors.myBookAuthor' (found 'OneToOne' expected 'Column')",
        ),
      );

      // @ts-ignore
      expect(self.stack.relation.getCollection('authors').relations.myBookAuthor).toStrictEqual({
        type: 'OneToOne',
        foreignCollection: 'book_author',
        originKey: 'authorFk',
        originKeyTarget: 'authorId',
      });
      expect(self.schema.fields.myBookAuthor).toBeDefined();
      expect(self).toEqual(customizer);
    });

    describe('when a list is filtered on a missing one to one field', () => {
      const listMissingNote = async (passportRecords: Record<string, unknown>[]) => {
        const personRecords = [{ personId: 1 }, { personId: 2 }];
        const passports = factories.collection.build({
          name: 'passports',
          schema: factories.collectionSchema.build({
            fields: {
              passportId: factories.columnSchema.numericPrimaryKey().build(),
              ownerId: factories.columnSchema.build({
                columnType: 'Number',
                filterOperators: new Set(['Equal', 'In']),
              }),
              note: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['Equal', 'Present', 'Missing']),
              }),
            },
          }),
        });
        passports.list = jest.fn().mockImplementation(async (_, filter, projection) => {
          const matching = filter?.conditionTree
            ? filter.conditionTree.apply(passportRecords, passports, 'Europe/Paris')
            : passportRecords;

          return projection.apply(matching);
        });
        const persons = factories.collection.build({
          name: 'persons',
          schema: factories.collectionSchema.build({
            fields: {
              personId: factories.columnSchema.numericPrimaryKey().build({
                filterOperators: new Set(['Equal', 'NotEqual', 'In']),
              }),
            },
          }),
        });
        persons.list = jest.fn().mockImplementation(async (_, filter, projection) => {
          const matching = filter?.conditionTree
            ? filter.conditionTree.apply(personRecords, persons, 'Europe/Paris')
            : personRecords;

          return projection.apply(matching);
        });

        const dsc = new DataSourceCustomizer();
        dsc.addDataSource(async () =>
          factories.dataSource.buildWithCollections([passports, persons]),
        );
        dsc.customizeCollection('persons', collection =>
          collection.addOneToOneRelation('passport', 'passports', { originKey: 'ownerId' }),
        );
        const dataSource = await dsc.getDataSource(logger);

        return dataSource
          .getCollection('persons')
          .list(
            factories.caller.build(),
            new Filter({ conditionTree: new ConditionTreeLeaf('passport:note', 'Missing') }),
            new Projection('personId'),
          );
      };

      it('should keep the persons whose passport holds no note', async () => {
        const records = await listMissingNote([{ passportId: 10, ownerId: 1, note: 'kept' }]);

        expect(records).toStrictEqual([{ personId: 2 }]);
      });

      it('should keep every person when no passport holds a note', async () => {
        const records = await listMissingNote([]);

        expect(records).toStrictEqual([{ personId: 1 }, { personId: 2 }]);
      });
    });
  });

  describe('addSegment', () => {
    it('should add a segment', async () => {
      const { dsc, customizer } = await setup();

      const generator = async () => new ConditionTreeLeaf('fieldName', 'Present');

      const self = customizer.addSegment('new segment', generator);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.segment.getCollection('authors').segments['new segment']).toStrictEqual(
        generator,
      );
      expect(self.schema.segments).toEqual(expect.arrayContaining(['new segment']));
      expect(self).toEqual(customizer);
    });
  });

  describe('disableFieldSorting', () => {
    it('should disable sort on field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.disableFieldSorting('firstName');
      await dsc.getDataSource(logger);

      expect(
        // @ts-ignore
        self.stack.sortEmulate.getCollection('authors').disabledSorts.has('firstName'),
      ).toBeTrue();
      expect(self).toEqual(customizer);
    });
  });

  describe('emulateFieldSorting', () => {
    it('should emulate sort on field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.emulateFieldSorting('firstName');
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.sortEmulate.getCollection('authors').sorts.has('firstName')).toBeTrue();
      expect(self).toEqual(customizer);
    });
  });

  describe('replaceFieldSorting', () => {
    it('should replace sort on field', async () => {
      const { dsc, customizer } = await setup();

      const sortClauses = [{ field: 'firstName', ascending: true }];
      const self = customizer.replaceFieldSorting('firstName', sortClauses);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.sortEmulate.getCollection('authors').sorts.get('firstName')).toStrictEqual(
        new Sort(...sortClauses),
      );
      expect(self).toEqual(customizer);
    });
  });

  describe('replaceFieldWriting', () => {
    it('should replace write on field', async () => {
      const { dsc, customizer } = await setup();

      const definition: WriteDefinition = jest.fn();
      const self = customizer.replaceFieldWriting('firstName', definition);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.write.getCollection('authors').handlers.firstName).toStrictEqual(
        definition,
      );
      expect(self).toEqual(customizer);
    });
  });

  describe('emulateFieldFiltering', () => {
    it('should emulate operator on field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.emulateFieldFiltering('lastName');
      await dsc.getDataSource(logger);

      expect(
        // @ts-ignore
        self.stack.earlyOpEmulate.getCollection('authors').fields.get('lastName'),
      ).toStrictEqual(
        new Map(
          [
            'Equal',
            'NotEqual',
            'Present',
            'Blank',
            'In',
            'NotIn',
            'StartsWith',
            'EndsWith',
            'IStartsWith',
            'IEndsWith',
            'Contains',
            'NotContains',
            'IContains',
            'NotIContains',
            'Missing',
            'Like',
            'ILike',
            'LongerThan',
            'ShorterThan',
            'IncludesAll',
            'IncludesNone',
          ].map(k => [k, null]),
        ),
      );
      expect(self).toEqual(customizer);
    });
  });

  describe('emulateFieldOperator', () => {
    it('should emulate operator on field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.emulateFieldOperator('firstName', 'Present');
      await dsc.getDataSource(logger);

      expect(
        // @ts-ignore
        self.stack.earlyOpEmulate.getCollection('authors').fields.get('firstName').get('Present'),
      ).not.toBeUndefined();
      expect(self).toEqual(customizer);
    });
  });

  describe('replaceFieldOperator', () => {
    it('should replace operator on field', async () => {
      const { dsc, customizer } = await setup();

      const replacer = async () => new ConditionTreeLeaf('fieldName', 'NotEqual', null);

      const self = customizer.replaceFieldOperator('firstName', 'Present', replacer);
      await dsc.getDataSource(logger);

      expect(
        // @ts-ignore
        self.stack.earlyOpEmulate.getCollection('authors').fields.get('firstName').get('Present'),
      ).toStrictEqual(replacer);
      expect(self).toEqual(customizer);
    });
  });

  describe('replaceFieldBinaryMode', () => {
    it('should replace binary mode on field', async () => {
      const { dsc, customizer } = await setup();

      const self = customizer.replaceFieldBinaryMode('binary', 'hex');
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.binary.getCollection('authors').useHexConversion.get('binary')).toBeTrue();
      expect(self).toEqual(customizer);
    });
  });

  describe('replaceSearch', () => {
    it('should call the search decorator', async () => {
      const { dsc, customizer } = await setup();

      const replacer = async search =>
        ({ field: 'firstName', operator: 'Equal', value: search } as const);

      const self = customizer.replaceSearch(replacer);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.search.getCollection('authors').replacer).toStrictEqual(replacer);
      expect(self).toEqual(customizer);
    });
  });

  describe('addHook', () => {
    it('should call the hook decorator', async () => {
      const { dsc, customizer } = await setup();

      const hookHandler = () => {};

      const self = customizer.addHook('Before', 'List', hookHandler);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.hook.getCollection('authors').hooks.List.before).toStrictEqual([
        hookHandler,
      ]);
      expect(self).toEqual(customizer);
    });
  });

  describe('overrideCreate', () => {
    it('should add the handler to the stack', async () => {
      const { dsc, customizer } = await setup();

      const handler = async () => [];

      const self = customizer.overrideCreate(handler);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.override.getCollection('authors').createHandler).toStrictEqual(handler);
      expect(self).toEqual(customizer);
    });
  });

  describe('overrideUpdate', () => {
    it('should add the handler to the stack', async () => {
      const { dsc, customizer } = await setup();

      const handler = async () => {};

      const self = customizer.overrideUpdate(handler);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.override.getCollection('authors').updateHandler).toStrictEqual(handler);
      expect(self).toEqual(customizer);
    });
  });

  describe('overrideDelete', () => {
    it('should add the handler to the stack', async () => {
      const { dsc, customizer } = await setup();

      const handler = async () => {};

      const self = customizer.overrideDelete(handler);
      await dsc.getDataSource(logger);

      // @ts-ignore
      expect(self.stack.override.getCollection('authors').deleteHandler).toStrictEqual(handler);
      expect(self).toEqual(customizer);
    });
  });

  describe('setFieldNullable', () => {
    describe('when the field is already optional', () => {
      it('should not change anything', async () => {
        const { dsc, bookCustomizer } = await setup();

        const self = bookCustomizer.setFieldNullable('title');
        await dsc.getDataSource(logger);

        expect((self.schema.fields.title as ColumnSchema).allowNull).toStrictEqual(true);
      });
    });

    describe('when the field is not optional', () => {
      it('should make it optional', async () => {
        const { dsc, bookCustomizer } = await setup();

        const self = bookCustomizer.setFieldNullable('numberOfPages');
        await dsc.getDataSource(logger);

        expect((self.schema.fields.numberOfPages as ColumnSchema).allowNull).toStrictEqual(true);
      });

      describe('when the field also include `Present` validation', () => {
        it('should make it optional and remove validation', async () => {
          const { dsc, bookCustomizer } = await setup();

          const self = bookCustomizer.setFieldNullable('numberOfCoWriter');
          await dsc.getDataSource(logger);

          const column = self.schema.fields.numberOfCoWriter as ColumnSchema;
          expect(column.allowNull).toStrictEqual(true);
          expect(column.validation).toHaveLength(1);
          expect(column.validation[0].operator).toBe('LessThan');
        });
      });
    });
  });
});
