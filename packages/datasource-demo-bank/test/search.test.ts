import type { Caller, ConditionTree, DataSource } from '@forestadmin/datasource-toolkit';

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';
import {
  Aggregation,
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Filter,
  Page,
  PaginatedFilter,
  Projection,
} from '@forestadmin/datasource-toolkit';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { FLAGS } from '../src/customizations/actions/case-flags';
import { FILTERABLE_FIELDS } from '../src/customizations/shared/case-file';
import { createDemoBankDataSource } from '../src/index';
import { relationNames } from '../src/seed/schema';

jest.setTimeout(120_000);

const caller = { id: 1, email: 'jest@example.com', timezone: 'Europe/Paris' } as Caller;
const EMULATED = [...FILTERABLE_FIELDS, ...FLAGS];
const CASE_LINKS = relationNames()
  .filter(link => link.target === 'kyc_cases' && ['ManyToOne', 'OneToOne'].includes(link.kind))
  .map(link => [link.table, link.name]);

const leaf = (field: string, operator, value?: unknown) =>
  new ConditionTreeLeaf(field, operator, value);

describe('search on kyc_cases', () => {
  const cwd = process.cwd();
  const computed: string[] = [];
  const emulated: string[] = [];
  let folder: string;
  let dataSource: DataSource;

  const kycCases = () => dataSource.getCollection('kyc_cases');

  const search = async (text: string) => {
    computed.length = 0;

    return (
      await kycCases().list(
        caller,
        new PaginatedFilter({ search: text, searchExtended: false, page: new Page(0, 50) }),
        new Projection('id', 'reference'),
      )
    ).map(row => row.reference);
  };

  const searchCount = async (text: string) =>
    (
      await kycCases().aggregate(
        caller,
        new Filter({ search: text, searchExtended: false }),
        new Aggregation({ operation: 'Count' }),
      )
    )[0]?.value ?? 0;

  const count = async (tree: ConditionTree) =>
    (
      await kycCases().aggregate(
        caller,
        new Filter({ conditionTree: tree }),
        new Aggregation({ operation: 'Count' }),
      )
    )[0]?.value ?? 0;
  const caseOf = async (reference: string, fields: string[]) =>
    (
      await kycCases().list(
        caller,
        new PaginatedFilter({ conditionTree: leaf('reference', 'Equal', reference) }),
        new Projection('id', ...fields),
      )
    )[0];

  beforeAll(async () => {
    const customize = DataSourceCustomizer.prototype.customizeCollection;
    jest
      .spyOn(DataSourceCustomizer.prototype, 'customizeCollection')
      .mockImplementation(function spy(name, handle) {
        if (name !== 'kyc_cases') return customize.call(this, name, handle);

        return customize.call(this, name, collection => {
          const { addField, emulateFieldFiltering } = collection;

          collection.emulateFieldFiltering = field => {
            emulated.push(field);

            return emulateFieldFiltering.call(collection, field);
          };

          collection.addField = (field, definition) =>
            addField(
              field,
              EMULATED.includes(field)
                ? {
                    ...definition,
                    getValues: (records, context) => {
                      computed.push(field);

                      return definition.getValues(records, context);
                    },
                  }
                : definition,
            );

          return handle(collection);
        });
      });
    folder = mkdtempSync(path.join(tmpdir(), 'demo-bank-search-'));
    process.chdir(folder);
    dataSource = await createDemoBankDataSource()(
      () => {},
      async () => {},
    );
  });

  afterAll(() => {
    jest.restoreAllMocks();
    process.chdir(cwd);
    rmSync(folder, { recursive: true, force: true });
  });

  it('should keep every field emulated for filtering out of the search', () => {
    expect([...emulated].sort()).toEqual([...EMULATED].sort());
  });

  it.each(['KYC-DEMO-0001', 'DEMO-0001'])(
    'should find only KYC-DEMO-0001 by "%s" without computing an emulated field',
    async text => {
      const references = await search(text);

      expect(references).toContain('KYC-DEMO-0001');
      references.forEach(reference => expect(reference).toContain('DEMO-0001'));
      expect(computed).toEqual([]);
    },
  );

  it('should find a case by its customer name without computing an emulated field', async () => {
    const { customer } = await caseOf('KYC-DEMO-0001', ['customer:display_name']);
    const [firstName] = String((customer as { display_name: string }).display_name).split(' ');

    expect(await search(firstName)).toContain('KYC-DEMO-0001');
    expect(computed).toEqual([]);
    expect(await searchCount(firstName)).toBeLessThan(Number(await count(null)));
  });

  it('should search the text of a case for true without computing a flag', async () => {
    const id = randomUUID();
    await kycCases().create(caller, [
      { id, reference: 'KYC-TEST-TRUE', status: 'OPEN', notes: 'Address confirmed true' },
    ]);

    try {
      const references = await search('true');

      expect(references).toContain('KYC-TEST-TRUE');
      expect(computed).toEqual([]);
      expect(await searchCount('true')).toBeLessThan(Number(await count(null)));
    } finally {
      await kycCases().delete(caller, new Filter({ conditionTree: leaf('id', 'Equal', id) }));
    }
  });

  it.each(CASE_LINKS)(
    'should find the rows of a case by an extended search on %s through %s, without computing a case field',
    async (name, link) => {
      const rows = (fields: string[], filter: PaginatedFilter) =>
        dataSource.getCollection(name).list(caller, filter, new Projection('id', ...fields));
      const [linked] = await rows(
        [`${link}:reference`],
        new PaginatedFilter({ conditionTree: leaf(`${link}:reference`, 'Present') }),
      );
      expect(linked).toBeDefined();
      const { reference } = linked[link] as { reference: string };
      computed.length = 0;

      const found = await rows(
        [`${link}:reference`],
        new PaginatedFilter({ search: reference, searchExtended: true, page: new Page(0, 15) }),
      );

      expect(found.length).toBeGreaterThan(0);
      found.forEach(row => expect(row[link]).toEqual({ reference }));
      expect(computed).toEqual([]);
    },
  );

  it('should still filter on auto_check and risk_decided', async () => {
    const opened = await caseOf('KYC-DEMO-0001', ['auto_check']);
    const pending = await caseOf('KYC-DEMO-0003', []);
    computed.length = 0;

    expect(
      await count(
        ConditionTreeFactory.intersect(
          leaf('id', 'In', [opened.id]),
          leaf('auto_check', 'Equal', opened.auto_check),
        ),
      ),
    ).toBe(1);
    expect(
      await count(
        ConditionTreeFactory.intersect(
          leaf('id', 'In', [pending.id]),
          leaf('risk_decided', 'Equal', 'MEDIUM'),
        ),
      ),
    ).toBe(1);
    expect(
      await count(
        ConditionTreeFactory.intersect(
          leaf('id', 'In', [pending.id]),
          leaf('risk_decided', 'Equal', 'LOW'),
        ),
      ),
    ).toBe(0);
    expect(
      await count(
        ConditionTreeFactory.intersect(
          leaf('id', 'In', [opened.id]),
          leaf('auto_check', 'NotEqual', opened.auto_check),
        ),
      ),
    ).toBe(0);
    expect(computed).toEqual(expect.arrayContaining(['auto_check', 'risk_decided']));
  });

  it.each([
    ['is_business', false],
    ['can_verify_document', true],
    ['can_request_company_documents', false],
    ['can_park_for_screening', false],
    ['can_be_approved', false],
  ])('should still filter KYC-DEMO-0001 on %s = %p', async (flag, value) => {
    const { id } = await caseOf('KYC-DEMO-0001', []);
    const tree = ConditionTreeFactory.intersect(leaf('id', 'In', [id]), leaf(flag, 'Equal', value));
    computed.length = 0;

    expect(await count(tree)).toBe(1);
    expect(computed).toContain(flag);
    expect(
      await count(
        ConditionTreeFactory.intersect(leaf('id', 'In', [id]), leaf(flag, 'Equal', !value)),
      ),
    ).toBe(0);
    expect(
      await kycCases().list(
        caller,
        new PaginatedFilter({ conditionTree: tree }),
        new Projection('reference'),
      ),
    ).toEqual([{ reference: 'KYC-DEMO-0001' }]);
  });
});
