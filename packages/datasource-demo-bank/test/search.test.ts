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
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { createDemoBankDataSource } from '../src/index';

jest.setTimeout(120_000);

const caller = { id: 1, email: 'jest@example.com', timezone: 'Europe/Paris' } as Caller;
const EMULATED = [
  'auto_check',
  'risk_decided',
  'is_business',
  'can_verify_document',
  'can_request_company_documents',
  'can_park_for_screening',
  'can_be_approved',
];

const leaf = (field: string, operator, value?: unknown) =>
  new ConditionTreeLeaf(field, operator, value);

describe('search on kyc_cases', () => {
  const cwd = process.cwd();
  const computed: string[] = [];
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
          const { addField } = collection;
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

  it.each(['KYC-DEMO-0001', 'DEMO-0001'])(
    'should find KYC-DEMO-0001 by "%s" without computing an emulated field',
    async text => {
      expect(await search(text)).toContain('KYC-DEMO-0001');
      expect(computed).toEqual([]);
    },
  );

  it('should find a case by its customer name without computing an emulated field', async () => {
    const { customer } = await caseOf('KYC-DEMO-0001', ['customer:display_name']);
    const [firstName] = String((customer as { display_name: string }).display_name).split(' ');

    expect(await search(firstName)).toContain('KYC-DEMO-0001');
    expect(computed).toEqual([]);
  });

  it('should not compute a flag for a search on true', async () => {
    await search('true');

    expect(computed).toEqual([]);
  });

  it.each(['business_events', 'documents', 'information_requests', 'investigations', 'qa_reviews'])(
    'should not compute a case field for an extended search on %s',
    async name => {
      computed.length = 0;

      await dataSource
        .getCollection(name)
        .list(
          caller,
          new PaginatedFilter({ search: 'DEMO-0001', searchExtended: true, page: new Page(0, 15) }),
          new Projection('id'),
        );

      expect(computed).toEqual([]);
    },
  );

  it('should still filter on auto_check and risk_decided', async () => {
    const opened = await caseOf('KYC-DEMO-0001', ['auto_check']);
    const pending = await caseOf('KYC-DEMO-0003', []);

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

    expect(await count(tree)).toBe(1);
    expect(
      await kycCases().list(
        caller,
        new PaginatedFilter({ conditionTree: tree }),
        new Projection('reference'),
      ),
    ).toEqual([{ reference: 'KYC-DEMO-0001' }]);
  });
});
