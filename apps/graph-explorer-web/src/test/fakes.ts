/** Test doubles shared by the specs: a scripted fetch and an instant, recording sleep. */
import type { ApiErrorBody, DomainErrorDetails } from '@adhd/sox-graph-source/wire';

export const BASE = 'http://127.0.0.1:3199/api';

export type FetchHandler = (request: Request, call: number) => Response | Promise<Response>;

export interface FakeFetch {
  fetch: (input: Request) => Promise<Response>;
  calls: Request[];
}

export function fakeFetch(handler: FetchHandler): FakeFetch {
  const calls: Request[] = [];
  return {
    calls,
    fetch: async (input: Request) => {
      calls.push(input);
      return handler(input, calls.length);
    },
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function errorResponse(
  status: number,
  canonical: ApiErrorBody['code'],
  details: DomainErrorDetails | undefined,
  message = 'boom',
): Response {
  const body: ApiErrorBody = { code: canonical, message, ...(details !== undefined && { details }) };
  return jsonResponse(body, status);
}

export function recordingSleep(): { sleep: (ms: number, signal: AbortSignal) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}
