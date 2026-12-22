import type { WriteStream } from 'fs';

// The ESM browser build imports this CommonJS file, and Node ESM resolves no path without its extension.
// eslint-disable-next-line import/extensions
import Deserializer from 'jsonapi-serializer/lib/deserializer.js';
import superagent from 'superagent';

import AgentHttpError, {
  AgentTimeoutError,
  AgentUnreachableError,
  BROWSER_NETWORK_ERROR_CODE,
  UnexpectedAgentAnswerError,
} from './errors';

function isSuperagentTimeout(error: unknown): error is Error & { timeout: number } {
  const { code, timeout } = (error ?? {}) as { code?: unknown; timeout?: unknown };

  return error instanceof Error && code === 'ECONNABORTED' && typeof timeout === 'number';
}

// Any other failure without an HTTP answer (a JWT that cannot be signed, a malformed agent URL) is a
// fault on the caller's side, not an agent to restart, so it propagates raw.
const UNREACHABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

function unreachableCause(error: unknown): (Error & { code: string }) | undefined {
  if (Object.prototype.toString.call(error) !== '[object Error]') return undefined;

  const { code, crossDomain } = error as { code?: unknown; crossDomain?: unknown };

  if (crossDomain === true) {
    return Object.assign(error as Error, { code: BROWSER_NETWORK_ERROR_CODE });
  }

  return typeof code === 'string' && UNREACHABLE_ERROR_CODES.has(code)
    ? (error as Error & { code: string })
    : undefined;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A function is called on every request, for a caller whose tokens expire before its client. */
export type AgentToken = string | (() => string);

function logUnauthorizedFailure(error: unknown): void {
  console.error('onUnauthorized failed, the agent error is thrown anyway:', error);
}

type AnswerStream = {
  status: number;
  headers?: Record<string, string | undefined>;
  on?: (event: string, listener: (chunk?: unknown) => void) => void;
};

const COMPRESSIONS = new Set<string>(['gzip', 'deflate']);

async function decodedText(chunks: BlobPart[], encoding?: string): Promise<string | undefined> {
  const body = new Blob(chunks);

  if (!COMPRESSIONS.has(encoding)) return body.text();

  try {
    const format = encoding as CompressionFormat;

    return await new Response(body.stream().pipeThrough(new DecompressionStream(format))).text();
  } catch {
    return undefined;
  }
}

function isNotCsv({ status, headers }: AnswerStream): boolean {
  return status >= 300 || Boolean(headers?.['content-type']?.startsWith('text/html'));
}

function closedDestinationError(stream: WriteStream): Error {
  return (
    stream.errored ??
    new Error('The destination of the export was closed before the whole CSV was written')
  );
}

function toTransportError(error: unknown): unknown {
  if (isSuperagentTimeout(error)) return new AgentTimeoutError(error.message, error.timeout);

  const unreachable = unreachableCause(error);

  return unreachable ? new AgentUnreachableError(unreachable) : error;
}

export default class HttpRequester {
  protected readonly deserializer: Deserializer;

  // protected: the in-process subclasses override query()/stream() and need the same default.
  protected get timezone(): string {
    return this.options.timezone ?? 'Europe/Paris';
  }

  private get baseUrl() {
    const prefix = this.options.prefix ? `/${this.options.prefix}` : '';

    return `${this.options.url}${prefix}`;
  }

  protected get bearerToken(): string {
    return typeof this.token === 'function' ? this.token() : this.token;
  }

  constructor(
    private readonly token: AgentToken,
    protected readonly options: {
      prefix?: string;
      url: string;
      timezone?: string;
      defaultTimeoutMs?: number;
      withCredentials?: boolean;
      onUnauthorized?: () => void | Promise<void>;
    },
  ) {
    this.deserializer = new Deserializer({ keyForAttribute: 'camelCase' });
  }

  // Any transport reaching the agent must build this exact AgentHttpError shape — the approval-gate
  // detection in domains/action.ts routes on it. Shared with in-process transports via subclassing.
  protected buildError(status: number, body: unknown, text?: string): AgentHttpError {
    const hasBody = !!body && typeof body === 'object' && Object.keys(body).length > 0;

    return new AgentHttpError(status, hasBody ? body : parseJson(text), text);
  }

  protected async deserialize<Data>(
    body: unknown,
    text: string | undefined,
    skipDeserialization?: boolean,
  ): Promise<Data> {
    if (skipDeserialization) return body as Data;

    try {
      return (await this.deserializer.deserialize(body)) as Data;
    } catch {
      return (body ?? text) as Data;
    }
  }

  async query<Data = unknown>({
    method,
    path,
    body,
    query,
    maxTimeAllowed,
    contentType,
    skipDeserialization,
  }: {
    method: 'get' | 'post' | 'put' | 'delete';
    path: string;
    body?: Record<string, unknown>;
    query?: Record<string, unknown>;
    maxTimeAllowed?: number;
    contentType?: 'application/json' | 'text/csv';
    skipDeserialization?: boolean;
  }): Promise<Data> {
    const tokenAtRequest = this.bearerToken;

    try {
      const url = this.buildUrl(path);

      const req = superagent[method](url)
        .timeout(maxTimeAllowed ?? this.options.defaultTimeoutMs ?? 10_000)
        .set('Authorization', `Bearer ${tokenAtRequest}`)
        .set('Content-Type', contentType ?? 'application/json')
        .set('Accept', contentType ?? 'application/json')
        .query({ timezone: this.timezone, ...query });

      if (this.options.withCredentials) req.withCredentials();
      if (body) req.send(body);

      const response = await req;

      return await this.deserialize<Data>(response.body, response.text, skipDeserialization);
    } catch (error) {
      const res = (error as { response?: { status?: number; body?: unknown; text?: string } })
        .response;
      if (!res) throw toTransportError(error);

      if (res.status === 401) this.notifyUnauthorized(tokenAtRequest);

      const text = typeof res.text === 'string' ? res.text : undefined;

      throw this.buildError(res.status ?? 0, res.body, text);
    }
  }

  async stream({
    path: reqPath,
    query,
    contentType = 'text/csv',
    maxTimeAllowed,
    stream,
  }: {
    path: string;
    query?: Record<string, unknown>;
    contentType: 'text/csv';
    maxTimeAllowed?: number;
    stream: WriteStream;
  }): Promise<void> {
    const url = this.buildUrl(reqPath);

    if (stream.destroyed) throw closedDestinationError(stream);

    return new Promise<void>((resolve, reject) => {
      let refusedStatus: number | undefined;

      // superagent leaves the destination open when an answer fails.
      const fail = (error: unknown) => {
        reject(error);
        stream.destroy();
      };

      const failTransport = (error: unknown) => {
        const failure = toTransportError(error);
        const isRefusalCut = refusedStatus !== undefined && !(failure instanceof AgentTimeoutError);
        fail(isRefusalCut ? this.buildError(refusedStatus, undefined) : failure);
      };

      // Like the admin UI, an export has no default deadline: a large CSV streams for minutes.
      const request = superagent
        .get(url)
        .timeout(maxTimeAllowed ?? 0)
        .set('Authorization', `Bearer ${this.bearerToken}`)
        .set('Accept', contentType)
        .query({ timezone: this.timezone, ...query })
        .on('error', failTransport)
        // A piped request writes an error answer into the stream like a CSV, so its status decides.
        .on('response', (response: AnswerStream) => {
          response.on?.('error', failTransport);

          if (response.status < 400) {
            if (!isNotCsv(response)) return;

            fail(
              new UnexpectedAgentAnswerError(
                'The agent answered the export with no CSV: check its URL and any proxy in front of it.',
              ),
            );
            request.abort();

            return;
          }

          refusedStatus = response.status;
          this.rejectRefusedStream(response, reject);
        });

      request
        .pipe(stream)
        .on('finish', () => {
          if (refusedStatus === undefined) resolve();
        })
        .on('close', () => {
          if (stream.writableFinished) return;

          request.abort();
          reject(
            refusedStatus === undefined
              ? closedDestinationError(stream)
              : this.buildError(refusedStatus, undefined),
          );
        })
        // superagent signals a compressed answer cut short by emitting `end` on the file stream.
        .on('end', () => {
          if (refusedStatus !== undefined || stream.writableEnded) return;

          const truncated = Object.assign(new Error('The agent answer ended before its end'), {
            code: 'Z_BUF_ERROR',
          });
          fail(new AgentUnreachableError(truncated));
        })
        .on('error', err => {
          request.abort();

          // A failed pipe pauses the answer, so a refusal's own reading would never reach its end.
          if (refusedStatus !== undefined) {
            reject(this.buildError(refusedStatus, undefined));
          } else {
            console.error('Error occurred while streaming response:', err);
            reject(err);
          }
        });
    });
  }

  private rejectRefusedStream(response: AnswerStream, reject: (error: Error) => void): void {
    if (typeof response.on !== 'function') {
      reject(this.buildError(response.status, undefined));

      return;
    }

    const chunks: BlobPart[] = [];
    response.on('data', chunk => chunks.push(chunk as BlobPart));
    response.on('end', async () => {
      const text = await decodedText(chunks, response.headers?.['content-encoding']);
      reject(this.buildError(response.status, parseJson(text), text));
    });
  }

  // A 401 answered to a token the caller has since replaced (another environment) is not about the
  // session it holds now. The token is only read again when someone listens: a function may sign one.
  private notifyUnauthorized(tokenAtRequest: string): void {
    const { onUnauthorized } = this.options;

    if (!onUnauthorized) return;

    try {
      if (this.bearerToken !== tokenAtRequest) return;

      Promise.resolve(onUnauthorized()).catch(logUnauthorizedFailure);
    } catch (error) {
      logUnauthorizedFailure(error);
    }
  }

  static escapeUrlSlug(name: string): string {
    return encodeURI(name);
  }

  static is404Error(error: unknown): boolean {
    return error instanceof AgentHttpError && error.status === 404;
  }

  protected buildUrl(path: string): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;

    // A record id comes in already encoded with encodeURIComponent, because the agent's router reads
    // a `+` in a path param as a space: encoding the whole path again must keep its `%XX` escapes.
    const encodedPath = HttpRequester.escapeUrlSlug(normalizedPath).replace(
      /%25([0-9A-Fa-f]{2})/g,
      '%$1',
    );

    return new URL(`${this.baseUrl}${encodedPath}`).toString();
  }
}
