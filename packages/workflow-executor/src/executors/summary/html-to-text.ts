import { Parser } from 'htmlparser2';

import describeFiles, { describeFileValue } from './describe-files';

// Ten times what a step's summary holds: reading more HTML costs time and cannot show.
const MAX_HTML_LENGTH = 200_000;
// The parser's time grows with the square of the depth, far past what real HTML nests.
const MAX_DEPTH = 5_000;
const HIDDEN_TAGS = new Set(['script', 'style', 'template', 'title']);
const INLINE_TAGS = new Set(
  (
    'a abbr b bdi bdo big cite code data del dfn em font i img ins kbd label mark q s samp ' +
    'small span strike strong sub sup time tt u var wbr'
  ).split(' '),
);
const CELL_TAGS = new Set(['td', 'th']);
const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'caption']);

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

function cutHtml(html: string): string {
  const kept = html.slice(0, MAX_HTML_LENGTH);
  const lastTag = kept.lastIndexOf('<');

  return lastTag > kept.lastIndexOf('>') ? kept.slice(0, lastTag) : kept;
}

function describeImage(alt = '', src = ''): string {
  const isFile = /^\s*(?:data:|\[(?:image|file): )/i.test(src);

  return [alt, isFile ? describeFileValue(src.trim()) : ''].filter(Boolean).join(' ');
}

// Unlike `htmlToPlainText`, which keeps HTML written on purpose, every tag is dropped here.
export default function htmlToText(html: string): string {
  const source = html.length > MAX_HTML_LENGTH ? describeFiles(html) : html;
  const parts: string[] = [];
  const linkTargets: (string | undefined)[] = [];
  const openCells: boolean[] = [false];
  let depth = 0;
  let hiddenDepth = 0;
  let preformattedDepth = 0;
  let notice =
    source.length > MAX_HTML_LENGTH
      ? `[rest of the HTML not read: ${html.length} characters in total]`
      : '';

  const write = (text: string) => {
    if (hiddenDepth === 0) parts.push(text);
  };

  // A block inside a cell must not take the cell out of its row.
  const breakLine = (name: string) => {
    if (INLINE_TAGS.has(name) || CELL_TAGS.has(name)) return;
    write(openCells[openCells.length - 1] && !TABLE_TAGS.has(name) ? ' ' : '\n');
  };

  const parser = new Parser({
    onopentag(name, { alt, href, src }) {
      depth += 1;

      if (depth > MAX_DEPTH) {
        notice = '[rest of the HTML not read: too deeply nested]';
        parser.pause();

        return;
      }

      if (HIDDEN_TAGS.has(name)) hiddenDepth += 1;
      if (name === 'pre') preformattedDepth += 1;
      if (name === 'a') linkTargets.push(href);
      if (name === 'table') openCells.push(false);
      if (CELL_TAGS.has(name)) openCells[openCells.length - 1] = true;
      breakLine(name);
      if (name === 'li') write('- ');
      if (name === 'img') write(describeImage(alt, src));
    },
    ontext(text) {
      write(preformattedDepth ? text : text.replace(/\s+/g, ' '));
    },
    onclosetag(name) {
      depth -= 1;

      if (name === 'a') {
        const target = linkTargets.pop();
        if (target && !target.startsWith('#')) write(` (${describeFileValue(target.trim())})`);
      }

      if (CELL_TAGS.has(name)) {
        openCells[openCells.length - 1] = false;
        write(' | ');
      }

      breakLine(name);
      if (name === 'table') openCells.pop();
      if (HIDDEN_TAGS.has(name)) hiddenDepth -= 1;
      if (name === 'pre') preformattedDepth -= 1;
    },
  });

  parser.end(source.length > MAX_HTML_LENGTH ? cutHtml(source) : source);

  return [readableText(parts.join('')), notice].filter(Boolean).join('\n');
}
