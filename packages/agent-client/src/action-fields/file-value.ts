import type { File } from '../types';

import { InvalidActionFileValueError } from '../errors';

// Below the argument-count limit of String.fromCharCode in every engine.
const BASE64_CHUNK_SIZE = 0x8000;

function isFileType(type: string): boolean {
  return type === 'File';
}

function isFileListType(type: string): boolean {
  return type === 'FileList';
}

function isFile(value: unknown): value is File {
  const candidate = value as File;

  return (
    typeof value === 'object' &&
    value !== null &&
    candidate.buffer instanceof Uint8Array &&
    typeof candidate.mimeType === 'string' &&
    typeof candidate.name === 'string'
  );
}

function toBase64(bytes: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;

  // Node encodes in native code, about a hundred times faster than the loop a browser needs.
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }

  let binary = '';

  for (let start = 0; start < bytes.length; start += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(start, start + BASE64_CHUNK_SIZE));
  }

  return btoa(binary);
}

function makeDataUri({ mimeType, buffer, ...mediaTypes }: File): string {
  const encoded = Object.entries(mediaTypes)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${encodeURIComponent(value as string)}`)
    .join(';');

  const header = encoded ? `data:${mimeType};${encoded}` : `data:${mimeType}`;

  return `${header};base64,${toBase64(buffer)}`;
}

function fileError(fieldName: string, detail: string): Error {
  return new InvalidActionFileValueError(`Field "${fieldName}" ${detail}`);
}

function encodeFileValue(value: unknown, fieldName: string): string | null | undefined {
  if (value === null) return null;

  if (value === undefined) return undefined;

  // Callers that address the file indirectly (mcp-server upload handles) keep their sentinel:
  // validating strings here would break them, and the agent owns the final validation.
  if (typeof value === 'string') return value;

  if (isFile(value)) return makeDataUri(value);

  throw fileError(
    fieldName,
    'expects a file: pass { buffer, mimeType, name } or a string holding a data uri.',
  );
}

export type EncodedFileValue = string | null | undefined;

export default function encodeFileFieldValue<T>(
  type: string,
  value: T,
  fieldName: string,
): T | EncodedFileValue | EncodedFileValue[] {
  if (isFileListType(type)) {
    if (value === null || value === undefined) return value;

    if (!Array.isArray(value)) {
      throw fileError(fieldName, 'expects a list of files: pass an array.');
    }

    return value.map(item => encodeFileValue(item, fieldName));
  }

  if (isFileType(type)) return encodeFileValue(value, fieldName);

  // A file reaching a field that is not declared as one is never intentional, and it would be
  // JSON-serialized into the column as {"buffer":{"type":"Buffer",...}} without any error. A list
  // field (['String'], or a Json column holding an array) takes the same path through an array.
  if (isFile(value) || (Array.isArray(value) && value.some(isFile))) {
    throw fileError(
      fieldName,
      `takes ${type}, not a file: send the file to a File field instead. If this field is ` +
        'meant to take one, the action must declare it as type File or carry the ' +
        '"file picker" widget.',
    );
  }

  return value;
}
