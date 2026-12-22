import { Parser } from 'htmlparser2';

import describeFiles from './describe-files';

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

function readableLine(line: string): string {
  const text = line.replace(/\s+/g, ' ').trim();
  let end = text.length;
  while (end > 0 && ' |'.includes(text[end - 1])) end -= 1;

  return text.slice(0, end);
}

// Unlike `htmlToPlainText`, which keeps HTML written on purpose, every tag is dropped here.
export default function htmlToText(html: string): string {
  const parts: string[] = [];
  const linkTargets: (string | undefined)[] = [];
  let depth = 0;
  let hiddenDepth = 0;
  let preformattedDepth = 0;

  const parser = new Parser({
    onopentag(name, { alt, href, src }) {
      depth += 1;

      if (depth > MAX_DEPTH) {
        parts.push('\n[rest of the HTML not read: too deeply nested]');
        parser.pause();

        return;
      }

      if (HIDDEN_TAGS.has(name)) hiddenDepth += 1;
      if (name === 'pre') preformattedDepth += 1;
      if (name === 'a') linkTargets.push(href);
      if (!INLINE_TAGS.has(name) && !CELL_TAGS.has(name)) parts.push('\n');
      if (name === 'li') parts.push('- ');

      if (name === 'img') {
        const image = /^\s*data:/i.test(src ?? '') ? describeFiles(src.trim()) : '';
        parts.push([alt, image].filter(Boolean).join(' '));
      }
    },
    ontext(text) {
      if (hiddenDepth === 0) parts.push(preformattedDepth ? text : text.replace(/\s+/g, ' '));
    },
    onclosetag(name) {
      depth -= 1;
      if (HIDDEN_TAGS.has(name)) hiddenDepth -= 1;
      if (name === 'pre') preformattedDepth -= 1;

      if (name === 'a') {
        const target = linkTargets.pop();
        if (target && !target.startsWith('#')) parts.push(` (${describeFiles(target.trim())})`);
      }

      if (CELL_TAGS.has(name)) parts.push(' | ');
      else if (!INLINE_TAGS.has(name)) parts.push('\n');
    },
  });

  parser.end(html);

  return describeFiles(parts.join(''))
    .split(/[\r\n]+/)
    .map(readableLine)
    .filter(Boolean)
    .join('\n');
}
