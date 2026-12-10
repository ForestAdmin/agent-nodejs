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
      new PaginatedFilter({ conditionTree: tree }),
      new Projection(...fields),
    );
  const caseOf = async (reference: string) =>
    (await list(leaf('reference', 'Equal', reference), ['id', ...FLAGS]))[0];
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

  describe('on KYC-DEMO-0001, the happy path', () => {
    let id: unknown;
    const approvable = () =>
      count(both(leaf('id', 'In', [id]), leaf('can_be_approved', 'Equal', true)));

    beforeAll(async () => {
      ({ id } = await caseOf('KYC-DEMO-0001'));
    });

    it('should not be approvable while its ID is not verified, and Approve KYC refuses it', async () => {
      expect(await flagsOf(id)).toEqual({
        is_business: false,
        can_verify_document: true,
        can_request_company_documents: false,
        can_park_for_screening: false,
        can_be_approved: false,
      });
      expect(await approvable()).toBe(0);
      expect(await run('Approve KYC', id)).toMatchObject({
        type: 'Error',
        message: expect.stringMatching(/^Cannot approve KYC-DEMO-0001: /),
      });
    });

    it('should become approvable once Verify document passed its ID', async () => {
      expect(await run('Verify document', id)).toMatchObject({ type: 'Success' });

      expect(await approvable()).toBe(1);
      expect(
        await count(
          both(
            leaf('id', 'In', [id]),
            leaf('status', 'In', ['OPEN', 'IN_REVIEW']),
            leaf('can_verify_document', 'Equal', true),
          ),
        ),
      ).toBe(1);
    });

    it('should drop every in-progress flag once approved', async () => {
      expect(await run('Approve KYC', id)).toMatchObject({ type: 'Success' });

      expect(await flagsOf(id)).toEqual({
        is_business: false,
        can_verify_document: false,
        can_request_company_documents: false,
        can_park_for_screening: false,
        can_be_approved: false,
      });
      expect(await approvable()).toBe(0);
    });
  });

  it('should let a case be parked for screening once an open hit lands on its holder', async () => {
    const [kyc] = await list(
      both(leaf('status', 'Equal', 'IN_REVIEW'), leaf('can_park_for_screening', 'Equal', false)),
      ['id', 'customer_id'],
    );
    const [member] = await dataSource.getCollection('customer_members').list(
      caller,
      new PaginatedFilter({
        conditionTree: both(
          leaf('customer_id', 'Equal', kyc.customer_id),
          leaf('until', 'Missing'),
        ),
      }),
      new Projection('individual_id'),
    );
    const [hit] = await dataSource
      .getCollection('screening_hits')
      .list(
        caller,
        new PaginatedFilter({ conditionTree: leaf('status', 'Equal', 'OPEN') }),
        new Projection('id'),
      );
    expect(await run('Park for screening', kyc.id)).toMatchObject({ type: 'Error' });

    await dataSource
      .getCollection('screening_hits')
      .update(caller, byId(hit.id), { individual_id: member.individual_id });

    expect((await flagsOf(kyc.id)).can_park_for_screening).toBe(true);
    expect(await run('Park for screening', kyc.id)).toMatchObject({ type: 'Success' });
  });

  it('should stop offering company documents once a company case has them all', async () => {
    const [kyc] = await list(leaf('can_request_company_documents', 'Equal', true), [
      'id',
      'customer:business_id',
    ]);
    const fresh = new Date().toISOString();
    await dataSource.getCollection('documents').create(
      caller,
      ['COMPANY_REGISTRATION', 'ARTICLES_OF_ASSOCIATION', 'UBO_DECLARATION'].map(type => ({
        id: randomUUID(),
        kyc_case_id: kyc.id,
        business_id: (kyc.customer as RecordData).business_id,
        document_type: type,
        issued_at: fresh,
        uploaded_at: fresh,
        check_result: 'PASSED',
      })),
    );

    expect((await flagsOf(kyc.id)).can_request_company_documents).toBe(false);
    expect(await run('Request company documents', kyc.id)).toMatchObject({
      type: 'Error',
      message: expect.stringMatching(/are on file and valid\.$/),
    });
  });
});
