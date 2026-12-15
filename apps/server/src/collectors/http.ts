import { z } from 'zod';
import { CollectorError } from './types';

export const record = z.record(z.string(), z.unknown());
export const records = z.array(record);
export type RecordData = z.infer<typeof record>;
type FetchOptions = RequestInit & { tls?: { rejectUnauthorized: boolean } };
export type Fetch = (url: string, init?: FetchOptions) => Promise<Response>;
export const num = (value: unknown) => {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
export const str = (value: unknown) => (typeof value === 'string' && value.length ? value : undefined);
export const obj = (value: unknown) => record.safeParse(value).data ?? {};
export const flag = (value: unknown) => value === true || value === 1 || value === '1';

/** Why a request failed, without the URL, body or the HTTP client's own message. */
export type RequestFailure =
  | 'timeout'
  | 'cancelled'
  | 'connect'
  | 'refused'
  | 'reset'
  | 'unreachable'
  | 'dns'
  | 'redirect'
  | 'tls'
  | 'unexpected'
  | 'too-large'
  | 'failed';

const failures: Record<RequestFailure, string> = {
  timeout: 'timed out',
  cancelled: 'request was cancelled',
  connect: 'could not connect',
  refused: 'refused the connection',
  reset: 'closed the connection',
  unreachable: 'is unreachable',
  dns: 'host name not found',
  redirect: 'answered with a redirect',
  tls: 'TLS handshake failed',
  unexpected: 'returned unexpected data',
  'too-large': 'sent too much data',
  failed: 'request failed',
};

/**
 * Error codes and names, as fetch reports them. Bun 1.3 reports a refused port, a DNS miss and a TLS port speaking
 * plain HTTP all as `ConnectionRefused`; Bun 1.4 tells them apart (`ECONNREFUSED`, `ENOTFOUND`, `EPROTO`).
 */
const codes = new Map<string, RequestFailure>([
  ['TimeoutError', 'timeout'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['AbortError', 'cancelled'],
  ['ConnectionRefused', 'connect'],
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'reset'],
  ['EPIPE', 'reset'],
  ['UND_ERR_SOCKET', 'reset'],
  ['EHOSTUNREACH', 'unreachable'],
  ['ENETUNREACH', 'unreachable'],
  ['EHOSTDOWN', 'unreachable'],
  ['ENETDOWN', 'unreachable'],
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['EAI_NONAME', 'dns'],
  ['UnexpectedRedirect', 'redirect'],
  ['EPROTO', 'tls'],
]);

/** Maps what fetch threw (Bun's `code`, a DOMException `name`, or Node's `cause.code`) to a failure. */
export function requestFailure(error: unknown): RequestFailure {
  const fields = (value: unknown) => {
    const o = typeof value === 'object' && value !== null ? (value as { name?: unknown; code?: unknown }) : {};
    return [o.code, o.name].filter((v): v is string => typeof v === 'string');
  };
  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
  for (const key of [...fields(error), ...fields(cause)]) {
    const failure = codes.get(key);
    if (failure) return failure;
    if (/CERT|TLS|SSL/.test(key)) return 'tls';
  }
  return 'failed';
}

export class SourceRequestError extends CollectorError {
  constructor(
    source: string,
    readonly reason: RequestFailure,
  ) {
    super(`${source} ${failures[reason]}`);
  }
}

export class SourceHttpError extends CollectorError {
  constructor(
    source: string,
    readonly code: number,
  ) {
    super(`${source} returned HTTP ${code}`);
  }
}

/** `maxBytes` caps the response body; bigger bodies are cut off while streaming. No cap unless given. */
export type SourceOptions = FetchOptions & { maxBytes?: number };

export async function sourceJson<T>(
  source: string,
  fetcher: Fetch,
  url: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  { maxBytes, ...init }: SourceOptions = {},
): Promise<T> {
  let text: string;
  // Aborting the request, not just cancelling the body, is what closes the connection on Bun 1.3.
  const stop = new AbortController();
  try {
    const response = await fetcher(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000), stop.signal]),
      redirect: 'error',
    });
    if (!response.ok) {
      // The body is never read; abort first so an endless error page stops downloading, then cancel it.
      stop.abort();
      await response.body?.cancel().catch(() => undefined);
      throw new SourceHttpError(source, response.status);
    }
    text = maxBytes === undefined ? await response.text() : await readBounded(source, response, maxBytes, stop);
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new SourceRequestError(source, requestFailure(error));
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SourceRequestError(source, 'unexpected');
  }
  const result = schema.safeParse(json);
  if (result.success) return result.data;
  throw new SourceRequestError(source, 'unexpected');
}

/** Reads a body as text, stopping the request as soon as it passes `maxBytes` (Content-Length or not). */
async function readBounded(source: string, response: Response, maxBytes: number, stop: AbortController) {
  const tooLarge = async () => {
    stop.abort();
    await response.body?.cancel().catch(() => undefined);
    return new SourceRequestError(source, 'too-large');
  };
  if (Number(response.headers.get('content-length')) > maxBytes) throw await tooLarge();
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.releaseLock();
      throw await tooLarge();
    }
    chunks.push(value);
  }
  return new Blob(chunks).text();
}

export async function batch<T, U>(rows: T[], limit: number, fn: (row: T) => Promise<U>): Promise<U[]> {
  const results: U[] = [];
  for (let i = 0; i < rows.length; i += limit) {
    const settled = await Promise.allSettled(rows.slice(i, i + limit).map(fn));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

/** What `readCapped` can do besides cancelling the body when it stops early. */
export interface ReadCappedOptions {
  /**
   * The fetch's own controller, aborted before the body is cancelled whenever reading stops early (over `max`,
   * whether by Content-Length or while streaming, or past the deadline). On Bun 1.3 cancelling a fetch body does
   * not close the connection, and the download goes on in the background; aborting the request does. Leave it out
   * for a body that is not a fetch's, such as an incoming request.
   */
  abort?: AbortController;
}

/**
 * A request or response body as text, or why it was cut off: over `max` bytes, or not finished within `deadlineMs`.
 * Stops at the limit (or at once when Content-Length is already over it), so an oversized body is never buffered
 * whole: it aborts `options.abort` if given, then cancels the stream.
 */
export async function readCapped(
  message: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  max: number,
  deadlineMs: number,
  options: ReadCappedOptions = {},
): Promise<string | 'too-large' | 'timeout'> {
  const length = Number(message.headers.get('content-length') ?? 0);
  if (length > max) {
    options.abort?.abort();
    await message.body?.cancel().catch(() => {});
    return 'too-large';
  }
  const reader = message.body?.getReader();
  if (!reader) return '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
  });
  const stop = (why: 'too-large' | 'timeout') => {
    options.abort?.abort();
    reader.cancel().catch(() => {});
    return why;
  };
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === 'timeout') return stop('timeout');
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) return stop('too-large');
      chunks.push(next.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}
