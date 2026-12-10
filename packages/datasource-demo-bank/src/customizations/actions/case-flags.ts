import type { ConditionTree, RecordData } from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  PaginatedFilter,
  Sort,
} from '@forestadmin/datasource-toolkit';

import { CLOSED_CASE, ID_TYPES, approvalBlocker, caseParties, kycFindings } from './onboarding';
import { companyDocuments } from '../shared/case-file';

const KEY_OPERATORS = ['Equal', 'In'];
const MATCH_TIMEZONE = 'UTC';
const FLAG_DEPENDENCIES = ['id', 'customer_id', 'type', 'status'];

type Waiter = {
  keys: unknown[];
  tree: ConditionTree;
  sort?: { field: string; ascending: boolean };
  resolve: (rows: RecordData[]) => void;
  reject: (error: Error) => void;
};
type Batch = {
  name: string;
  field: string | null;
  values: Set<unknown>;
  fields: Set<string>;
  waiters: Waiter[];
};

const eq = (field: string, value: unknown) =>
  new ConditionTreeLeaf(field, Array.isArray(value) ? 'In' : 'Equal', value);

function keyLeafOf(leaves: ConditionTree[]) {
  return leaves.find(
    leaf => leaf instanceof ConditionTreeLeaf && KEY_OPERATORS.includes(leaf.operator),
  ) as ConditionTreeLeaf | undefined;
}

function positionsByValue(rows: RecordData[], field: string | null) {
  const positions = new Map<unknown, number[]>();
  if (!field) return positions;
  rows.forEach((row, position) => {
    if (!positions.has(row[field])) positions.set(row[field], []);
    positions.get(row[field]).push(position);
  });

  return positions;
}

async function runBatch(dataSource, batch: Batch) {
  const collection = dataSource.getCollection(batch.name);
  const conditionTree = batch.field
    ? eq(batch.field, [...batch.values])
    : ConditionTreeFactory.union(...batch.waiters.map(waiter => waiter.tree));
  const rows = await collection.list(new PaginatedFilter({ conditionTree }), [...batch.fields]);
  const positions = positionsByValue(rows, batch.field);

  batch.waiters.forEach(({ keys, tree, sort, resolve }) => {
    const candidates = batch.field
      ? [...new Set(keys.flatMap(key => positions.get(key) || []))]
          .sort((a, b) => a - b)
          .map(position => rows[position])
      : rows;
    const found = tree.apply(candidates, collection, MATCH_TIMEZONE);
    resolve(sort ? new Sort(sort).apply(found) : found);
  });
}

function batchedReader(dataSource) {
  let pending = new Map<string, Batch>();

  const flush = () => {
    const batches = [...pending.values()];
    pending = new Map();
    batches.forEach(batch => {
      runBatch(dataSource, batch).catch(error => {
        batch.waiters.forEach(waiter => waiter.reject(error));
      });
    });
  };

  const list = (name: string, leaves: ConditionTree[], fields: string[], sort?) =>
    new Promise<RecordData[]>((resolve, reject) => {
      const tree = ConditionTreeFactory.intersect(...leaves);
      const keyLeaf = keyLeafOf(leaves);
      const field = keyLeaf?.field ?? null;
      let keys = [];

      if (keyLeaf) {
        keys = keyLeaf.operator === 'In' ? (keyLeaf.value as unknown[]) : [keyLeaf.value];
      }

      const id = `${name}:${field}`;

      if (!pending.size) setImmediate(flush);

      if (!pending.has(id)) {
        pending.set(id, { name, field, values: new Set(), fields: new Set(), waiters: [] });
      }

      const batch = pending.get(id);
      keys.forEach(key => batch.values.add(key));
      [...fields, ...tree.projection, ...(sort ? [sort.field] : [])].forEach(f =>
        batch.fields.add(f),
      );
      batch.waiters.push({ keys, tree, sort, resolve, reject });
    });

  return {
    list,
    one: async (name: string, id: unknown, fields: string[]) =>
      id ? (await list(name, [eq('id', id)], fields))[0] : null,
  };
}

const ID_DOCUMENT_FIELDS = ['id'];

async function isBusiness(d, kyc) {
  const customer = await d.one('customers', kyc.customer_id, ['business_id']);

  return Boolean(await d.one('businesses', customer?.business_id, ['id']));
}

async function partiesOf(d, kyc) {
  const customer = await d.one('customers', kyc.customer_id, ['id']);

  return customer ? caseParties(d, kyc) : null;
}

const caseInProgress = {
  can_verify_document: async (d, kyc) =>
    (
      await d.list(
        'documents',
        [eq('kyc_case_id', kyc.id), eq('document_type', ID_TYPES)],
        ID_DOCUMENT_FIELDS,
      )
    ).length > 0,
  can_request_company_documents: async (d, kyc, { business }) =>
    Boolean(business) && (await companyDocuments(d.list, kyc, business)).some(doc => !doc.ok),
  can_park_for_screening: async (d, kyc, parties) =>
    (await kycFindings(d, kyc, parties)).hits.some(hit => hit.status === 'OPEN'),
  can_be_approved: async (d, kyc, parties) => !(await approvalBlocker(d, kyc, parties)),
};

const FLAGS = ['is_business', ...Object.keys(caseInProgress)];

export default function addCaseFlags(collection) {
  const reads = new WeakMap();

  const readOf = context => {
    if (!reads.has(context)) {
      reads.set(context, { d: batchedReader(context.dataSource), parties: new Map() });
    }

    return reads.get(context);
  };

  const inProgressValueOf = async (flag, kyc, context) => {
    if (CLOSED_CASE.includes(kyc.status)) return false;
    const { d, parties } = readOf(context);
    if (!parties.has(kyc.id)) parties.set(kyc.id, partiesOf(d, kyc));
    const found = await parties.get(kyc.id);

    return Boolean(found) && caseInProgress[flag](d, kyc, found);
  };

  const addFlag = (flag, valueOf) => {
    collection.addField(flag, {
      columnType: 'Boolean',
      dependencies: FLAG_DEPENDENCIES,
      getValues: (records, context) => records.map(kyc => valueOf(kyc, context)),
    });
    collection.emulateFieldFiltering(flag);
  };

  addFlag('is_business', (kyc, context) => isBusiness(readOf(context).d, kyc));
  Object.keys(caseInProgress).forEach(flag =>
    addFlag(flag, (kyc, context) => inProgressValueOf(flag, kyc, context)),
  );
}

export { FLAGS };
