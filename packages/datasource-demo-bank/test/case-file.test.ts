import { idPaper } from '../src/customizations/shared/case-file';

const ada = { first_name: 'Ada', last_name: 'Testerson' };
const passport = { document_type: 'PASSPORT', document_number: 'QA1234567' };

describe('idPaper', () => {
  it('should show an ID not checked yet as waiting, without a validity it does not have', () => {
    expect(idPaper(ada, passport)).toEqual({
      ok: true,
      line: '○ Ada Testerson · Passport no. QA1234567: waiting for its check',
    });
  });

  it('should tick an ID only once it passed its check', () => {
    expect(
      idPaper(ada, { ...passport, check_result: 'PASSED', expires_at: '2031-08-19T12:00:00Z' }),
    ).toEqual({
      ok: true,
      line: '✓ Ada Testerson · Passport no. QA1234567, valid until 19/08/2031',
    });
  });

  it('should show an ID the provider could not read as needing a closer look', () => {
    expect(idPaper(ada, { ...passport, check_result: 'MANUAL_REVIEW' })).toEqual({
      ok: true,
      line: '⚠ Ada Testerson · Passport no. QA1234567: needs a closer look',
    });
  });
});
