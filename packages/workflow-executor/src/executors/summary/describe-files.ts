import cutText from './cut-text';

const MAX_FILE_NAME_LENGTH = 100;
// No word of a text is that long, and encoders wrap base64 between the two.
const MIN_WRAPPED_LINE_LENGTH = 40;
const MAX_WRAPPED_LINE_LENGTH = 76;
const MIN_LAST_LINE_LENGTH = 12;
const HEX_HASH = /^(?=.*\d)[\da-f]+$/;

// The name holds up to 255 characters, nine each once percent-encoded, and may hold a comma. Without
// `;base64,` to close the header, the first comma does, and only a known type tells it from prose.
// JSON may escape a slash, in the type as in the content.
const BASE64_HEADER =
  'data:([\\w.+-]{1,80}\\\\?\\/[\\w.+-]{1,80})?' +
  '((?:;(?:file)?name=[^;"<>\\r\\n]{0,2500}|;(?!(?:file)?name=)[^;,"<>\\r\\n]{0,300}){0,5}?);base64,';
const PLAIN_HEADER =
  'data:((?:application|audio|font|image|message|model|multipart|text|video)\\\\?\\/[\\w.+-]{1,80})?' +
  '((?:;[^;,"<>\\r\\n]{0,300}){0,5}),';
const BASE64_END = /(?!\\\/)[^\w+/=%-]/;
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

// Wrapped base64 goes on over the next lines. Its last line can be as short as a word, so it counts
// only when padded, or mixing cases or symbols as no word does: a few characters left beat a word lost.
function endOfBase64(text: string, start: number): number {
  const lineBreak = /(?:(?:\r\n?|\n)[ \t]*|\s{1,4})(?=[\w+/=%-])/y;
  let end = indexOfNext(BASE64_END, text, start);
  let lineLength = end - start;
  let totalLength = lineLength;

  while (lineLength <= MAX_WRAPPED_LINE_LENGTH && text[end - 1] !== '=') {
    lineBreak.lastIndex = end;
    if (!lineBreak.test(text)) break;

    const nextStart = lineBreak.lastIndex;
    const nextEnd = indexOfNext(BASE64_END, text, nextStart);
    const nextLine = text.slice(nextStart, nextEnd);
    if (HEX_HASH.test(nextLine)) break;

    totalLength += nextLine.length;

    if (nextLine.length < MIN_WRAPPED_LINE_LENGTH) {
      const isWrapped = lineLength === 0 || lineLength >= MIN_WRAPPED_LINE_LENGTH;
      const isLastLine =
        nextLine.endsWith('=') ||
        (nextLine.length >= MIN_LAST_LINE_LENGTH &&
          totalLength % 4 === 0 &&
          /[+/]|[a-z][A-Z]|[A-Z]{2}[a-z]/.test(nextLine));

      return isWrapped && isLastLine ? nextEnd : end;
    }

    end = nextEnd;
    lineLength = nextLine.length;
  }

  return end;
}

function fileNameOf(parameters: string): string | undefined {
  const encoded = /;(?:file)?name=([^;]*)/i.exec(parameters)?.[1];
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
  const type = mimeType?.replace('\\', '').toLowerCase() ?? 'unknown type';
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
