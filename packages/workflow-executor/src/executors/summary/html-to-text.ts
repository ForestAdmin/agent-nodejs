import { Parser } from 'htmlparser2';

import { addressOf } from './address';
import describeFiles, { describeFileValue } from './describe-files';

// Browsers stop nesting there too, and the parser's time grows with the square of the depth.
const MAX_DEPTH = 512;
const MAX_TAGS = 200_000;
// The parser keeps one entry for each of these tags left unclosed, and moves them all at the next one.
const MAX_FOREIGN_TAGS = 10_000;
const FOREIGN_TAGS = new Set(
  'svg math mi mo mn ms mtext annotation-xml foreignobject desc title'.split(' '),
);
const HIDDEN_TAGS = new Set(['script', 'style', 'template', 'title']);
const INLINE_TAGS = new Set(
  (
    'a abbr b bdi bdo big cite code data del dfn em font i img ins kbd label mark q s samp ' +
    'small span strike strong sub sup time tt u var wbr'
  ).split(' '),
);
const CELL_TAGS = new Set(['td', 'th']);
const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'caption']);

interface OpenTable {
  isInCell: boolean;
  hasTextInCell: boolean;
  filledCells: number;
  lineBreaks: number[];
}

function readableLine(line: string): string {
  const text = line.replace(/\s+/g, ' ').trim();
  let end = text.length;
  while (end > 0 && ' |'.includes(text[end - 1])) end -= 1;

  return text.slice(0, end);
}

function readableText(text: string): string {
  return describeFiles(text)
    .split(/[\r\n]+/)
    .map(readableLine)
    .filter(Boolean)
    .join('\n');
}

function describeImage(alt = '', src = ''): string {
  const isFile = /^\s*data:/i.test(src);

  return [alt, isFile ? describeFileValue(src.trim()) : ''].filter(Boolean).join(' ');
}

function describeTarget(href: string): string {
  const target = href.trim();
  if (target.startsWith('#')) return '';

  return /^data:/i.test(target) ? describeFileValue(target) : addressOf(target);
}

function openTable(): OpenTable {
  return { isInCell: false, hasTextInCell: false, filledCells: 0, lineBreaks: [] };
}

// Unlike `htmlToPlainText`, which keeps HTML written on purpose, every tag is dropped here.
export default function htmlToText(html: string): string {
  const parts: string[] = [];
  const linkTargets: (string | undefined)[] = [];
  const tables = [openTable()];
  let depth = 0;
  let tags = 0;
  let foreignTags = 0;
  let hiddenDepth = 0;
  let preformattedDepth = 0;
  let innermostLinkStart: number | undefined;
  let notice = '';

  const write = (text: string) => {
    if (hiddenDepth > 0) return;
    parts.push(text);
    if (text.trim()) tables[tables.length - 1].hasTextInCell = true;
  };

  const breakLine = (name: string) => {
    if (hiddenDepth > 0 || INLINE_TAGS.has(name) || CELL_TAGS.has(name)) return;
    const table = tables[tables.length - 1];
    if (table.isInCell && !TABLE_TAGS.has(name)) table.lineBreaks.push(parts.length);
    parts.push('\n');
  };

  // A block must not take its cell out of the row, unless it is a layout row, of one filled cell.
  const endRow = () => {
    const table = tables[tables.length - 1];

    if (table.filledCells > 1) {
      table.lineBreaks.forEach(index => {
        parts[index] = ' ';
      });
    }

    table.filledCells = 0;
    table.lineBreaks = [];
  };

  const parser = new Parser({
    onopentag(name, { alt, href, src }) {
      depth += 1;
      tags += 1;
      if (FOREIGN_TAGS.has(name)) foreignTags += 1;

      if (depth > MAX_DEPTH || tags > MAX_TAGS || foreignTags > MAX_FOREIGN_TAGS) {
        notice = '[the end of the HTML was not read: too complex]';
        parser.pause();

        return;
      }

      if (HIDDEN_TAGS.has(name)) hiddenDepth += 1;
      if (name === 'pre') preformattedDepth += 1;

      if (name === 'a') {
        linkTargets.push(href);
        innermostLinkStart = parts.length;
      }

      breakLine(name);
      if (name === 'table') tables.push(openTable());

      if (CELL_TAGS.has(name)) {
        Object.assign(tables[tables.length - 1], { isInCell: true, hasTextInCell: false });
      }

      if (name === 'li') parts.push(hiddenDepth ? '' : '- ');
      if (name === 'img') write(describeImage(alt, src));
    },
    ontext(text) {
      write(preformattedDepth ? text : text.replace(/\s+/g, ' '));
    },
    onclosetag(name) {
      depth -= 1;
      if (HIDDEN_TAGS.has(name)) hiddenDepth -= 1;
      if (name === 'pre') preformattedDepth -= 1;

      if (name === 'a') {
        const target = describeTarget(linkTargets.pop() ?? '');
        const start = innermostLinkStart ?? parts.length;
        const text = parts.slice(start).join('').trim();
        innermostLinkStart = undefined;

        if (/^(?:[a-z][a-z\d+.-]*:)?[\\/]{2}\S+$/i.test(text)) {
          parts.fill('', start);
          parts[start] = addressOf(text);
        }

        if (target) write(` (${target})`);
      }

      if (CELL_TAGS.has(name)) {
        const table = tables[tables.length - 1];

        if (table.hasTextInCell) {
          table.filledCells += 1;
          if (tables.length > 1) tables[tables.length - 2].hasTextInCell = true;
        }

        table.isInCell = false;
        if (hiddenDepth === 0) parts.push(' | ');
      }

      if (name === 'tr' || name === 'table') endRow();
      // The parser closes a table cut inside its opening tag, which it never opened.
      if (name === 'table' && tables.length > 1) tables.pop();

      breakLine(name);
    },
  });

  parser.end(html);

  return [notice, readableText(parts.join(''))].filter(Boolean).join('\n');
}
