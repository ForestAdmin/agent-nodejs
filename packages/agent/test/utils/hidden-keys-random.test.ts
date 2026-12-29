import { ValidationError } from '@forestadmin/datasource-toolkit';

import { withoutKeys } from '../../src/utils/held-keys';
import { restoreHiddenKeys, withKeysLeftOut } from '../../src/utils/hidden-keys';

type Row = {
  _id?: number;
  label: string;
  owner: string | null;
  place: { city: string | null; owner: string | null } | null;
  friends: string[];
};
/** What the user did to a stored row, `at` being its place, or to a new one. */
type Sent = { row: Row; at?: number; replaced: string[] };

const SAVES = 5000;
const FIRST_SEED = 1;

/** Numbers that follow from the seed alone, so that a save that fails can be run again. */
const randomFrom = (seed: number) => {
  let state = seed * 7919;

  return (below: number) => {
    state = (state * 48271) % 2147483647;

    return Math.floor((state / 2147483647) * below);
  };
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const hasId = (row: unknown) => '_id' in (row as Row);
const isHidden = (key: unknown) => String(key).startsWith('hidden');
const serve = (rows: Row[]) =>
  [['owner'], ['place', 'owner'], ['friends']].reduce(
    (served, path) => withoutKeys(served, path, isHidden) as Row[],
    rows,
  );
const hiddenIn = (value: unknown): string[] =>
  (JSON.stringify(value ?? null).match(/hidden-[\w-]+/g) ?? []).sort();

function store(random: (below: number) => number): Row[] {
  const ids = ['all', 'none', 'some'][random(3)];
  const keyAt = (name: string) => [`hidden-${name}`, `shown-${name}`, null][random(3)];

  return Array.from({ length: 1 + random(4) }, (_, at) => ({
    ...((ids === 'all' || (ids === 'some' && random(2))) && { _id: at + 1 }),
    // Some rows read the same.
    label: `label ${random(3)}`,
    owner: keyAt(`${at}-owner`),
    place: random(4) ? { city: random(2) ? 'Paris' : null, owner: keyAt(`${at}-place`) } : null,
    friends: Array.from({ length: random(4) }, (__, rank) => keyAt(`${at}-${rank}`)).filter(
      Boolean,
    ),
  }));
}

function change(rows: Sent[], random: (below: number) => number): Sent[] {
  const at = random(rows.length || 1);
  const target = rows[at];
  const added: Sent = {
    row: { label: `label ${random(3)}`, owner: null, place: null, friends: ['shown-new'] },
    replaced: [],
  };
  const edit = (row: Partial<Row>, ...replaced: string[]) =>
    rows.map(sent =>
      sent === target
        ? { ...sent, row: { ...sent.row, ...row }, replaced: [...sent.replaced, ...replaced] }
        : sent,
    );

  if (!target) return [added];

  const { friends, place } = target.row;

  return [
    () => edit({ label: 'edited' }),
    () => edit({ owner: 'shown-other' }, 'owner'),
    // Emptied by the user only when it shows something.
    () => edit({ place: null }, ...(place?.city || place?.owner ? ['place'] : [])),
    () => edit({ friends: [...friends, 'shown-other'] }),
    () => edit({ friends: friends.slice(1) }),
    () => rows.filter(sent => sent !== target),
    () => [...rows.slice(0, at), added, ...rows.slice(at)],
    () => [...rows.filter(sent => sent !== target), target],
  ][random(8)]();
}

/** The interface leaves out some of the empty fields, and an older one every id. */
function send(rows: Sent[], random: (below: number) => number): unknown[] {
  const isWithoutIds = !random(4);

  return clone(rows).map(({ row }) =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([name, value]) => !(name === '_id' && isWithoutIds) && (value !== null || random(3)),
      ),
    ),
  );
}

function save(seed: number) {
  const random = randomFrom(seed);
  const stored = store(random);
  const served = serve(clone(stored));
  let rows: Sent[] = clone(served).map((row, at) => ({ row, at, replaced: [] }));
  const changes = random(4);
  for (let count = 0; count < changes; count += 1) rows = change(rows, random);

  const sent = send(rows, random);
  let saved: Row[] | undefined;

  try {
    saved = restoreHiddenKeys('lines', clone(stored), served, sent) as Row[];
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
  }

  return { stored, served, rows, changes, sent, saved };
}

/** The hidden keys a row has to be saved with: those of the stored one, but where it was edited. */
const expectedOf = (stored: Row[], { at, replaced }: Sent) => {
  if (at === undefined) return [];
  const { owner, place, friends } = stored[at];

  return hiddenIn([
    friends,
    ...(replaced.includes('owner') ? [] : [owner]),
    ...(replaced.includes('place') ? [] : [place]),
  ]);
};

/** What the user sees of a row: an empty field, object included, is shown as a missing one. */
const read = ({ label, owner, place, friends }: Row) =>
  JSON.stringify([label, owner, place?.city, place?.owner, friends]);

/**
 * Rows that no id tells apart, and that read as they were served, are those served: one swapped for
 * another that reads the same cannot be known.
 */
function asReceived(served: Row[], rows: Sent[], sent: unknown[]): Sent[] {
  const isTold = (row: Row) => sent.some(hasId) && hasId(row);
  const places = [...served.keys()].filter(at => !isTold(served[at]));
  const untold = rows.filter(({ row }) => !isTold(row));
  const isAsServed =
    untold.length === places.length &&
    untold.every(({ row }, rank) => read(row) === read(served[places[rank]]));

  return isAsServed
    ? rows.map(sentRow =>
        isTold(sentRow.row)
          ? sentRow
          : { row: sentRow.row, at: places[untold.indexOf(sentRow)], replaced: [] },
      )
    : rows;
}

describe(`keys served since the list was loaded, over ${SAVES} random saves`, () => {
  const PATHS = [['owner'], ['place', 'owner']];
  const references = PATHS.map(path => ({
    path,
    foreignCollection: 'people',
    foreignKeyTarget: '_id',
  }));
  const wasHidden = (key: unknown) => /^(hidden|late)/.test(String(key));
  const serveWith = (rows: Row[], isOut: (key: unknown) => boolean) =>
    PATHS.reduce((served, path) => withoutKeys(served, path, isOut) as Row[], rows);
  const keysOf = ({ owner, place }: Partial<Row>) => [owner ?? null, place?.owner ?? null];

  it('should keep each on its row, unless the user replaced it', () => {
    let kept = 0;

    for (let seed = FIRST_SEED; seed < FIRST_SEED + SAVES; seed += 1) {
      const random = randomFrom(seed);
      const keyAt = (name: string) =>
        [`hidden-${name}`, `late-${name}`, `shown-${name}`, null][random(4)];
      const stored: Row[] = Array.from({ length: 1 + random(4) }, (_, at) => ({
        _id: at + 1,
        label: `label ${random(3)}`,
        owner: keyAt(`${at}-owner`),
        place: { city: 'Paris', owner: keyAt(`${at}-place`) },
        friends: [],
      }));
      let rows: Sent[] = serveWith(clone(stored), wasHidden).map((row, at) => ({
        row,
        at,
        replaced: [],
      }));

      for (let count = random(4); count > 0; count -= 1) {
        // Removing the whole object is told from leaving it out: the user saw its city.
        const next = change(rows, random);
        // Replacing every row at once is refused.
        const isKept = next.some(({ at }) => at !== undefined) || !next.length;
        if (isKept && next.every(({ row, at }) => at === undefined || row.place)) rows = next;
      }

      const served = serveWith(clone(stored), isHidden);
      const sent = clone(rows).map(({ row }) => row);
      const saved = restoreHiddenKeys(
        'lines',
        clone(stored),
        served,
        withKeysLeftOut(served, sent, references),
      ) as Row[];
      const expected = rows.map(({ row, at, replaced }) => {
        if (at === undefined) return keysOf(row);
        const [owner, place] = keysOf(stored[at]);

        return [replaced.includes('owner') ? row.owner : owner, place];
      });
      kept += JSON.stringify(expected).includes('late') ? 1 : 0;

      expect({ seed, keys: saved.map(keysOf) }).toEqual({ seed, keys: expected });
    }

    expect(kept).toBeGreaterThan(SAVES / 10);
  });
});

describe(`the hidden keys of a list, over ${SAVES} random saves`, () => {
  const saves = Array.from({ length: SAVES }, (_, index) => ({
    seed: FIRST_SEED + index,
    ...save(FIRST_SEED + index),
  }));

  it('should never refuse a save that changes nothing, and leave the list as it is', () => {
    const unchanged = saves.filter(({ changes }) => !changes);

    expect(unchanged.length).toBeGreaterThan(SAVES / 10);
    unchanged.forEach(({ seed, stored, saved }) =>
      expect({ seed, keys: saved?.map(hiddenIn) }).toEqual({ seed, keys: stored.map(hiddenIn) }),
    );
  });

  it('should never lose a hidden key, nor put it on another row', () => {
    const accepted = saves.filter(({ changes, saved }) => changes && saved);

    expect(accepted.length).toBeGreaterThan(SAVES / 10);
    accepted.forEach(({ seed, stored, served, rows, sent, saved }) => {
      const expected = asReceived(served, rows, sent).map(row => expectedOf(stored, row));

      expect({ seed, keys: saved.map(hiddenIn) }).toEqual({ seed, keys: expected });
    });
  });

  it('should accept any change to rows that all have their id', () => {
    const refused = saves.filter(
      ({ stored, sent, saved }) => !saved && stored.every(hasId) && sent.some(hasId),
    );

    expect(refused.map(({ seed }) => seed)).toEqual([]);
  });
});
