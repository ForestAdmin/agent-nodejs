const MAX_FILE_NAME_LENGTH = 100;
const MIN_WRAPPED_LINE_LENGTH = 40;

// A name may hold a comma, so the parameters run up to `;base64,` when there is one.
const DATA_URI_HEADER =
  /data:([\w.+-]{1,80}\/[\w.+-]{1,80})?((?:;[^;"<>\r\n]{0,300}){0,5}?)(;base64)?,/gi;
const WRAPPED_BASE64_LINE = new RegExp(`\\s{1,4}[\\w+/=%-]{${MIN_WRAPPED_LINE_LENGTH}}`, 'y');

function indexOfNext(pattern: RegExp, text: string, from: number): number {
  const matcher = new RegExp(pattern, 'g');
  matcher.lastIndex = from;

  return matcher.exec(text)?.index ?? text.length;
}

function endOfBase64(text: string, start: number): number {
  let end = indexOfNext(/[^\w+/=%-]/, text, start);
  WRAPPED_BASE64_LINE.lastIndex = end;

  while (WRAPPED_BASE64_LINE.test(text)) {
    end = indexOfNext(/[^\w+/=%-]/, text, WRAPPED_BASE64_LINE.lastIndex);
    WRAPPED_BASE64_LINE.lastIndex = end;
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

  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_FILE_NAME_LENGTH);
}

function describeFile(mimeType: string | undefined, parameters: string): string {
  const type = mimeType?.toLowerCase() ?? 'unknown type';
  const kind = type.startsWith('image/') ? 'image' : 'file';
  const name = fileNameOf(parameters);

  return name ? `[${kind}: ${name} (${type})]` : `[${kind}: ${type}]`;
}

// Replaces every file held as a data URI by its name and type, wherever it is in the text.
export default function describeFiles(text: string): string {
  const parts: string[] = [];
  let position = 0;
  DATA_URI_HEADER.lastIndex = 0;

  for (
    let header = DATA_URI_HEADER.exec(text);
    header !== null;
    header = DATA_URI_HEADER.exec(text)
  ) {
    const [, mimeType, parameters, base64] = header;

    if (mimeType || parameters || base64) {
      const payload = DATA_URI_HEADER.lastIndex;
      parts.push(text.slice(position, header.index), describeFile(mimeType, parameters));

      if (base64) position = endOfBase64(text, payload);
      else if (header.index === 0) position = text.length;
      else position = indexOfNext(/[\s"'<>]/, text, payload);

      DATA_URI_HEADER.lastIndex = position;
    }
  }

  return parts.length ? parts.join('') + text.slice(position) : text;
}
