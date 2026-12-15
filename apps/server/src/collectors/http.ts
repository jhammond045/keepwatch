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

export class SourceHttpError extends CollectorError {
  constructor(
    source: string,
    readonly code: number,
  ) {
    super(`${source} returned HTTP ${code}`);
  }
}

export async function sourceJson<T>(
  source: string,
  fetcher: Fetch,
  url: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  init: FetchOptions = {},
): Promise<T> {
  try {
    const response = await fetcher(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SourceHttpError(source, response.status);
    }
    const result = schema.safeParse(await response.json());
    if (result.success) return result.data;
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new CollectorError(`${source} request failed`);
  }
  throw new CollectorError(`${source} returned unexpected data`);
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
