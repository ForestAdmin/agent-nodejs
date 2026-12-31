import type {
  Caller,
  ConditionTree,
  DataSource,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import {
  Aggregation,
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Filter,
  PaginatedFilter,
  Projection,
  Sort,
} from '@forestadmin/datasource-toolkit';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import {
  approvalBlocker,
  caseParties,
  kycFindings,
} from '../src/customizations/actions/onboarding';
import { companyDocuments, reader } from '../src/customizations/shared/case-file';
import { createDemoBankDataSource } from '../src/index';

jest.setTimeout(120_000);

const caller = {
  id: 1,
  email: 'jest@example.com',
  firstName: 'Jest',
  lastName: 'Tester',
  team: 'Operations',
  role: 'Admin',
  tags: {},
  renderingId: 1,
  timezone: 'Europe/Paris',
} as unknown as Caller;
const FLAGS = [
  'is_business',
  'can_verify_document',
  'can_request_company_documents',
  'can_park_for_screening',
  'can_be_approved',
];
const IN_PROGRESS_FLAGS = FLAGS.slice(1);
const CLOSED = ['APPROVED', 'REJECTED'];
const ID_TYPES = ['PASSPORT', 'NATIONAL_ID', 'DRIVERS_LICENSE'];

const leaf = (field: string, operator, value?: unknown) =>
  new ConditionTreeLeaf(field, operator, value);
const both = (...trees: ConditionTree[]) => ConditionTreeFactory.intersect(...trees);
const byId = (id: unknown) => new Filter({ conditionTree: leaf('id', 'Equal', id) });

describe('kyc_cases state flags', () => {
  const cwd = process.cwd();
  let folder: string;
  let dataSource: DataSource;

  const kycCases = () => dataSource.getCollection('kyc_cases');
  const count = async (tree: ConditionTree) =>
    (
      await kycCases().aggregate(
        caller,
        new Filter({ conditionTree: tree }),
        new Aggregation({ operation: 'Count' }),
      )
    )[0]?.value ?? 0;
  const list = (tree: ConditionTree, fields: string[]) =>
    kycCases().list(
      caller,
      new PaginatedFilter({
        conditionTree: tree,
        sort: new Sort({ field: 'reference', ascending: true }),
      }),
      new Projection(...fields),
    );

  const firstOf = async (tree: ConditionTree, fields: string[]) => {
    const [kyc] = await list(tree, ['id', 'reference', ...fields]);
    expect(kyc).toBeDefined();

    return kyc;
  };

  const caseReader = () => {
    const d = {
      list: reader({
        getCollection: name => ({
          list: (filter, fields) =>
            dataSource.getCollection(name).list(caller, filter, new Projection(...fields)),
        }),
      }),
      one: async (name, id, fields) =>
        id ? (await d.list(name, [leaf('id', 'Equal', id)], fields))[0] : null,
    };

    return d;
  };

  const inProgress = (...trees: ConditionTree[]) => both(leaf('status', 'NotIn', CLOSED), ...trees);
  const flagsOf = async (id: unknown) => (await list(leaf('id', 'Equal', id), FLAGS))[0];
  const run = (action: string, id: unknown, values: RecordData = {}) =>
    kycCases().execute(caller, action, values, byId(id));

  beforeAll(async () => {
    folder = mkdtempSync(path.join(tmpdir(), 'demo-bank-flags-'));
    process.chdir(folder);
    dataSource = await createDemoBankDataSource()(
      () => {},
      async () => {},
    );
  });

  afterAll(() => {
    process.chdir(cwd);
    rmSync(folder, { recursive: true, force: true });
  });

  it('should declare the flags as filterable Boolean fields', () => {
    const { fields } = kycCases().schema;

    FLAGS.forEach(flag => {
      expect(fields[flag]).toMatchObject({ type: 'Column', columnType: 'Boolean' });
      expect((fields[flag] as { filterOperators: Set<string> }).filterOperators).toContain('Equal');
    });
  });

  it('should count as business exactly the cases whose customer has a company', async () => {
    const companies = await count(leaf('customer:business_id', 'Present'));

    expect(companies).toBeGreaterThan(0);
    expect(await count(leaf('is_business', 'Equal', true))).toBe(companies);
    expect(
      await count(
        both(leaf('is_business', 'Equal', true), leaf('customer:business_id', 'Missing')),
      ),
    ).toBe(0);
  });

  it.each(IN_PROGRESS_FLAGS)('should leave %s false on every decided case', async flag => {
    expect(await count(both(leaf('status', 'In', CLOSED), leaf(flag, 'Equal', true)))).toBe(0);
  });

  it('should give each case in progress the answer of the action helpers read case by case', async () => {
    const d = caseReader();
    const cases = await list(leaf('status', 'NotIn', CLOSED), [
      'id',
      'customer_id',
      'type',
      'status',
      ...FLAGS,
    ]);
    const expected = await Promise.all(
      cases.map(async kyc => {
        const parties = await caseParties(d, kyc);
        const ids = await d.list(
          'documents',
          [leaf('kyc_case_id', 'Equal', kyc.id), leaf('document_type', 'In', ID_TYPES)],
          ['id'],
        );
        const papers = parties.business
          ? await companyDocuments(d.list, kyc, parties.business)
          : [];

        return {
          is_business: Boolean(parties.business),
          can_verify_document: ids.length > 0,
          can_request_company_documents: papers.some(paper => !paper.ok),
          can_park_for_screening: (await kycFindings(d, kyc, parties)).hits.some(
            hit => hit.status === 'OPEN',
          ),
          can_be_approved: !(await approvalBlocker(d, kyc, parties)),
        };
      }),
    );

    expect(cases.length).toBeGreaterThan(0);
    expect(cases.map(kyc => Object.fromEntries(FLAGS.map(f => [f, kyc[f]])))).toEqual(expected);
  });

  it('should walk KYC-DEMO-0001 from its unverified ID to its approval', async () => {
    const kyc = await firstOf(leaf('reference', 'Equal', 'KYC-DEMO-0001'), [
      'customer_id',
      'type',
      'status',
    ]);
    const { id } = kyc;
    const approvable = () =>
      count(both(leaf('id', 'In', [id]), leaf('can_be_approved', 'Equal', true)));
    const d = caseReader();
    const blocker = await approvalBlocker(d, kyc, await caseParties(d, kyc));

    expect(await flagsOf(id)).toEqual({
      is_business: false,
      can_verify_document: true,
      can_request_company_documents: false,
      can_park_for_screening: false,
      can_be_approved: false,
    });
    expect(await approvable()).toBe(0);
    expect(blocker).toMatch(/ is not verified yet: run "Verify document"\.$/);
    expect(await run('Approve KYC', id)).toMatchObject({
      type: 'Error',
      message: `Cannot approve KYC-DEMO-0001: ${blocker}`,
    });
    expect(await run('Request company documents', id)).toMatchObject({
      type: 'Error',
      message: 'KYC-DEMO-0001 is not a company case.',
    });

    expect(await run('Verify document', id)).toMatchObject({ type: 'Success' });
    expect(await approvable()).toBe(1);

    expect(await run('Approve KYC', id)).toMatchObject({
      type: 'Success',
      message: expect.stringMatching(/^KYC-DEMO-0001 approved\. /),
    });
    expect(await flagsOf(id)).toEqual({
      is_business: false,
      can_verify_document: false,
      can_request_company_documents: false,
      can_park_for_screening: false,
      can_be_approved: false,
    });
    expect(await approvable()).toBe(0);
  });

  it('should refuse Verify document on a case in progress with no ID document', async () => {
    const kyc = await firstOf(inProgress(leaf('can_verify_document', 'Equal', false)), []);

    expect(await run('Verify document', kyc.id)).toMatchObject({
      type: 'Error',
      message: `No ID document on ${kyc.reference}: run "Request ID document".`,
    });
  });

  it('should approve a company case once its company file is complete, not before', async () => {
    const businessId = randomUUID();
    const customerId = randomUUID();
    const kyc = {
      id: randomUUID(),
      reference: 'KYC-TEST-BUSINESS',
      customer_id: customerId,
      status: 'IN_REVIEW',
      type: 'PERIODIC_REVIEW',
    };
    await dataSource
      .getCollection('businesses')
      .create(caller, [{ id: businessId, legal_name: 'Jest Test SAS', is_sanctioned: false }]);
    await dataSource.getCollection('customers').create(caller, [
      {
        id: customerId,
        business_id: businessId,
        customer_type: 'BUSINESS',
        status: 'ACTIVE',
        display_name: 'Jest Test SAS',
      },
    ]);
    await kycCases().create(caller, [kyc]);
    const d = caseReader();
    const blocker = await approvalBlocker(d, kyc, await caseParties(d, kyc));

    expect(blocker).toMatch(/^the company file is not complete: /);
    expect(await flagsOf(kyc.id)).toMatchObject({ is_business: true, can_be_approved: false });
    expect(await run('Approve KYC', kyc.id)).toMatchObject({
      type: 'Error',
      message: `Cannot approve KYC-TEST-BUSINESS: ${blocker}`,
    });

    const fresh = new Date().toISOString();
    await dataSource.getCollection('documents').create(
      caller,
      ['COMPANY_REGISTRATION', 'ARTICLES_OF_ASSOCIATION', 'UBO_DECLARATION'].map(type => ({
        id: randomUUID(),
        kyc_case_id: kyc.id,
        business_id: businessId,
        document_type: type,
        issued_at: fresh,
        uploaded_at: fresh,
        check_result: 'PASSED',
      })),
    );

    expect(await flagsOf(kyc.id)).toMatchObject({ is_business: true, can_be_approved: true });
    expect(await run('Approve KYC', kyc.id)).toMatchObject({
      type: 'Success',
      message: 'KYC-TEST-BUSINESS approved.',
    });
  });

  it('should leave every flag false on a case with no customer or an unknown one', async () => {
    const ids = [randomUUID(), randomUUID()];
    await kycCases().create(
      caller,
      [null, randomUUID()].map((customerId, i) => ({
        id: ids[i],
        customer_id: customerId,
        status: 'IN_REVIEW',
        type: 'ONBOARDING',
      })),
    );

    try {
      const cases = await list(leaf('id', 'In', ids), FLAGS);

      expect(cases).toEqual(ids.map(() => Object.fromEntries(FLAGS.map(f => [f, false]))));
      expect(
        await count(both(leaf('id', 'In', ids), leaf('can_be_approved', 'Equal', false))),
      ).toBe(2);
      expect(await count(leaf('can_park_for_screening', 'Equal', true))).toBeGreaterThan(0);
    } finally {
      await kycCases().delete(caller, new Filter({ conditionTree: leaf('id', 'In', ids) }));
    }
  });

  it('should read screening hits by subject, never the whole table', async () => {
    let collection = dataSource.getCollection('screening_hits') as unknown as {
      childCollection?: unknown;
      list: (...args: unknown[]) => unknown;
    };
    while (collection.childCollection) collection = collection.childCollection as typeof collection;
    const reads = jest.spyOn(collection, 'list');

    try {
      await list(inProgress(leaf('is_business', 'Equal', true)), FLAGS);

      expect(reads).toHaveBeenCalled();
      reads.mock.calls.forEach(([, filter]) =>
        expect((filter as Filter).conditionTree).toBeTruthy(),
      );
    } finally {
      reads.mockRestore();
    }
  });

  it('should let a case be parked for screening once an open hit lands on its holder', async () => {
    const kyc = await firstOf(
      both(leaf('status', 'Equal', 'IN_REVIEW'), leaf('can_park_for_screening', 'Equal', false)),
      ['customer_id'],
    );
    const [member] = await dataSource.getCollection('customer_members').list(
      caller,
      new PaginatedFilter({
        conditionTree: both(
          leaf('customer_id', 'Equal', kyc.customer_id),
          leaf('until', 'Missing'),
        ),
        sort: new Sort({ field: 'individual_id', ascending: true }),
      }),
      new Projection('individual_id'),
    );
    expect(member).toBeDefined();
    expect(await run('Park for screening', kyc.id)).toMatchObject({
      type: 'Error',
      message: `${kyc.reference} has no open screening hit: nothing to park it for.`,
    });

    await dataSource.getCollection('screening_hits').create(caller, [
      {
        id: randomUUID(),
        individual_id: member.individual_id,
        status: 'OPEN',
        reference: `HIT-TEST-${kyc.reference}`,
        screened_name: 'Jest Tester',
      },
    ]);

    expect((await flagsOf(kyc.id)).can_park_for_screening).toBe(true);
    expect(await run('Park for screening', kyc.id)).toMatchObject({
      type: 'Success',
      message: `${kyc.reference} is parked until the screening team decides on the hit.`,
    });
  });

  it('should request company documents until a company case has them all', async () => {
    const kyc = await firstOf(leaf('can_request_company_documents', 'Equal', true), [
      'customer:business_id',
    ]);
    const businessId = (kyc.customer as RecordData).business_id;
    const [business] = await dataSource
      .getCollection('businesses')
      .list(caller, byId(businessId) as PaginatedFilter, new Projection('legal_name'));

    expect(await run('Request company documents', kyc.id)).toMatchObject({ type: 'Success' });

    const fresh = new Date().toISOString();
    await dataSource.getCollection('documents').create(
      caller,
      ['COMPANY_REGISTRATION', 'ARTICLES_OF_ASSOCIATION', 'UBO_DECLARATION'].map(type => ({
        id: randomUUID(),
        kyc_case_id: kyc.id,
        business_id: businessId,
        document_type: type,
        issued_at: fresh,
        uploaded_at: fresh,
        check_result: 'PASSED',
      })),
    );

    expect((await flagsOf(kyc.id)).can_request_company_documents).toBe(false);
    expect(await run('Request company documents', kyc.id)).toMatchObject({
      type: 'Error',
      message: `All company documents of ${business.legal_name} are on file and valid.`,
    });
  });
});
