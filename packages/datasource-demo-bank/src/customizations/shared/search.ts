import { FILTERABLE_FIELDS } from './case-file';
import { relationNames } from '../../seed/schema';
import { FLAGS } from '../actions/case-flags';

const KYC_CASES = 'kyc_cases';
const UNSEARCHED_CASE_FIELDS = [...FILTERABLE_FIELDS, ...FLAGS];
const SEARCHED_CASE_RELATION_FIELDS = ['customer:display_name'];
const SEARCHED_LINKS = ['ManyToOne', 'OneToOne'];

// eslint-disable-next-line import/prefer-default-export
export function addCaseSearches(customizer) {
  customizer.customizeCollection(KYC_CASES, collection =>
    collection.replaceSearch({
      excludeFields: UNSEARCHED_CASE_FIELDS,
      includeFields: SEARCHED_CASE_RELATION_FIELDS,
    }),
  );

  const excludedByTable: Record<string, string[]> = {};
  relationNames()
    .filter(link => link.target === KYC_CASES && SEARCHED_LINKS.includes(link.kind))
    .forEach(link => {
      excludedByTable[link.table] = [
        ...(excludedByTable[link.table] || []),
        ...UNSEARCHED_CASE_FIELDS.map(field => `${link.name}:${field}`),
      ];
    });

  Object.entries(excludedByTable).forEach(([table, excludeFields]) =>
    customizer.customizeCollection(table, collection =>
      collection.replaceSearch({ excludeFields }),
    ),
  );
}
