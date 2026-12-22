import cutText from './cut-text';

const MAX_FILE_NAME_LENGTH = 100;
const WRAPPED_LINE_LENGTHS = [64, 76];

// The name holds up to 255 characters, nine each once percent-encoded, and may hold a comma. Without
// `;base64,` to close the header, the first comma does, and only a known type tells it from prose.
const BASE64_HEADER =
  'data:([\\w.+-]{1,80}\\/[\\w.+-]{1,80})?' +
  '((?:;name=[^;"<>\\r\\n]{0,2500}|;(?!name=)[^;,"<>\\r\\n]{0,300}){0,5}?);base64,';
const PLAIN_HEADER =
  'data:((?:application|audio|font|image|message|model|multipart|text|video)\\/[\\w.+-]{1,80})?' +
  '((?:;[^;,"<>\\r\\n]{0,300}){0,5}),';
const DATA_URI_HEADER = new RegExp(`${BASE64_HEADER}|${PLAIN_HEADER}`, 'gi');

interface FileHeader {
  start: number;
  end: number;
  isBase64: boolean;
  description: string;
}

function indexOfNext(pattern: RegExp, text: string, from: number): number {
  const matcher = new RegExp(pattern, 'g');
  matcher.lastIndex = from;

  return matcher.exec(text)?.index ?? text.length;
}

function endOfBase64(text: string, start: number): number {
  const lineBreak = /\s{1,4}(?=[\w+/=%-])/y;
  let lineStart = start;
  let end = indexOfNext(/[^\w+/=%-]/, text, start);

  while (WRAPPED_LINE_LENGTHS.includes(end - lineStart) && text[end - 1] !== '=') {
    lineBreak.lastIndex = end;
    if (!lineBreak.test(text)) break;

    const nextEnd = indexOfNext(/[^\w+/=%-]/, text, lineBreak.lastIndex);
    if (nextEnd - lineBreak.lastIndex > end - lineStart) break;

    lineStart = lineBreak.lastIndex;
    end = nextEnd;
  }

  return end;
}

function fileNameOf(parameters: string): string | undefined {
  const encoded = /;name=([^;]*)/i.exec(parameters)?.[1];
  if (!encoded) return undefined;

  let name = encoded;

  try {
    name = decodeURIComponent(encoded);
  } catch {
    // Not percent-encoded: the name reads as written.
  }

  return cutText(name.replace(/\s+/g, ' ').trim(), MAX_FILE_NAME_LENGTH);
}

export function describeFile(mimeType?: string, parameters = ''): string {
  const type = mimeType?.toLowerCase() ?? 'unknown type';
  const kind = type.startsWith('image/') ? 'image' : 'file';
  const name = fileNameOf(parameters);

  return name ? `[${kind}: ${name} (${type})]` : `[${kind}: ${type}]`;
}

function nextFile(text: string, from: number): FileHeader | undefined {
  DATA_URI_HEADER.lastIndex = from;

  for (let match = DATA_URI_HEADER.exec(text); match !== null; match = DATA_URI_HEADER.exec(text)) {
    const isBase64 = match[2] !== undefined;
    const mimeType = match[1] ?? match[3];
    const parameters = match[2] ?? match[4];

    if (isBase64 || mimeType || parameters) {
      return {
        start: match.index,
        end: DATA_URI_HEADER.lastIndex,
        isBase64,
        description: describeFile(mimeType, parameters),
      };
    }
  }

  return undefined;
}

// Replaces every file held as a data URI by its name and type, wherever it is in the text.
export default function describeFiles(text: string): string {
  const parts: string[] = [];
  let position = 0;

  for (let file = nextFile(text, 0); file; file = nextFile(text, position)) {
    parts.push(text.slice(position, file.start), file.description);
    position = file.isBase64
      ? endOfBase64(text, file.end)
      : indexOfNext(/[\s"'<>]/, text, file.end);
  }

  return parts.length ? parts.join('') + text.slice(position) : text;
}

// A value that is itself a file not in base64 (an SVG source, a text) is content to its last word.
export function describeFileValue(value: string): string {
  const file = nextFile(value, 0);

  return file?.start === 0 && !file.isBase64 ? file.description : describeFiles(value);
}
