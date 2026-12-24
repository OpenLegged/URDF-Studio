/**
 * Backend transport for the managed AI mode.
 *
 * When `VITE_AI_BACKEND_URL` (or `AI_BACKEND_URL`) is set, AI features send
 * structured context to the backend AI proxy (botbase → BotPilot), which owns
 * the prompt templates and the provider key — no AI credentials exist in the
 * browser bundle. Self-hosted deployments leave it unset and use the BYOK
 * direct-to-provider mode, or point it at their own proxy speaking the same
 * contract:
 *
 *   POST {base}/generate | {base}/inspect  → { success, data: { content } }
 *   POST {base}/chat                       → SSE `data: {"delta"|"done"|"error"}`
 *
 * Authentication is pluggable: the hosting shell registers a token provider
 * via `setAiBackendAuthTokenProvider` and requests carry it as a Bearer token.
 */

import {
  getAiBackendAuthToken,
  setAiBackendAuthTokenProvider,
} from '../../../shared/hostIntegrationState';
import { translations, type Language } from '@/shared/i18n';
import { resolveAiRuntimeEnv } from './aiRuntimeEnv';

// Preserve the feature-level public API while keeping the provider state in
// the import-free host facade.
export { setAiBackendAuthTokenProvider };

export function getAiBackendBaseUrl(): string {
  return resolveAiRuntimeEnv().backendUrl;
}

export function isAiBackendEnabled(): boolean {
  return Boolean(getAiBackendBaseUrl());
}

export class AiBackendRequestError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AiBackendRequestError';
    this.status = status;
  }

  localizedMessage(lang: Language): string {
    return translations[lang].aiBackendFailed;
  }
}

/**
 * True when the backend rejected the call for lack of a (valid) login —
 * callers surface a "please log in" hint instead of a raw request error.
 * Deliberately 401-only: 404 can also mean the route is missing upstream.
 */
export function isAiBackendAuthError(error: unknown): boolean {
  return error instanceof AiBackendRequestError && error.status === 401;
}

const buildRequestHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getAiBackendAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
};

const extractErrorMessage = (payload: unknown, fallback: string): string => {
  if (payload && typeof payload === 'object') {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  }
  return fallback;
};

export class AiBackendRateLimitError extends AiBackendRequestError {
  constructor(
    status: number,
    readonly retryAfter?: number,
    readonly partialReply = '',
  ) {
    super('AI service is temporarily busy', status);
    this.name = 'AiBackendRateLimitError';
  }

  override localizedMessage(lang: Language): string {
    const t = translations[lang];
    return this.retryAfter
      ? t.aiBusyRetryAfter.replace('{seconds}', String(this.retryAfter))
      : t.aiBusy;
  }
}

function retrySeconds(value: unknown): number {
  if (typeof value !== 'number' || value <= 0 || !Number.isSafeInteger(Math.ceil(value))) return 0;
  return Math.ceil(value);
}

function backendFailure(response: Response, payload: unknown, reply = ''): AiBackendRequestError {
  const detail =
    payload && typeof payload === 'object' && 'error' in payload ? payload.error : payload;
  const message =
    typeof detail === 'string'
      ? detail
      : extractErrorMessage(detail, extractErrorMessage(payload, ''));
  const code = detail && typeof detail === 'object' && 'code' in detail ? detail.code : undefined;
  const stream = response.ok;
  // Older proxies wrapped provider failures in a 502 or an SSE error string.
  if (
    response.status === 429 ||
    ((stream || response.status === 502) &&
      (code === 'model_rate_limit' ||
        code === 'rate_limit_exceeded' ||
        /\b(?:Error code:\s*429|model_rate_limit)\b/i.test(message)))
  ) {
    const header = response.headers?.get('Retry-After')?.trim() ?? '';
    const delay = /^\d+$/.test(header)
      ? Number(header)
      : /[a-z]/i.test(header)
        ? (Date.parse(header) - Date.now()) / 1000
        : 0;
    const hint =
      detail && typeof detail === 'object' && 'retryAfter' in detail
        ? detail.retryAfter
        : undefined;
    return new AiBackendRateLimitError(
      response.status,
      Math.max(retrySeconds(hint), retrySeconds(delay)) || undefined,
      reply,
    );
  }
  return new AiBackendRequestError(
    message || `AI backend HTTP ${response.status}`,
    stream ? undefined : response.status,
  );
}

/**
 * Non-streaming call (generate / inspect). Returns the raw model reply; JSON
 * parsing and normalization stay with the caller so managed mode and BYOK
 * mode share one pipeline.
 */
export async function requestAiBackendContent(
  path: string,
  body: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const response = await fetch(`${getAiBackendBaseUrl()}${path}`, {
    method: 'POST',
    headers: buildRequestHeaders(),
    body: JSON.stringify(body),
    signal: options.signal,
  });

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw backendFailure(response, payload);
  }

  const content =
    payload && typeof payload === 'object'
      ? (payload as { data?: { content?: unknown } }).data?.content
      : undefined;
  if (typeof content !== 'string' || !content) {
    throw new AiBackendRequestError('AI backend returned an empty response', response.status);
  }
  return content;
}

interface AiBackendStreamEvent {
  delta?: unknown;
  done?: unknown;
  error?: unknown;
  type?: unknown;
}

const parseSseEventData = (rawEvent: string): AiBackendStreamEvent | null => {
  const dataLines = rawEvent
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trimStart());
  if (dataLines.length === 0) {
    return null;
  }
  try {
    return JSON.parse(dataLines.join('\n')) as AiBackendStreamEvent;
  } catch {
    return null;
  }
};

export interface AiBackendChatStreamResult {
  reply: string;
  status: 'completed' | 'aborted';
}

/**
 * Streaming chat call. Feeds `onDelta` as chunks arrive and resolves with the
 * accumulated reply. An abort (signal) resolves with `status: 'aborted'` and
 * the partial reply; protocol/transport failures throw AiBackendRequestError.
 */
export async function streamAiBackendChat(
  body: unknown,
  options: { signal?: AbortSignal; onDelta?: (delta: string) => void } = {},
): Promise<AiBackendChatStreamResult> {
  let reply = '';

  try {
    const response = await fetch(`${getAiBackendBaseUrl()}/chat`, {
      method: 'POST',
      headers: buildRequestHeaders(),
      body: JSON.stringify(body),
      signal: options.signal,
    });

    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      throw backendFailure(response, payload);
    }
    if (!response.body) {
      throw new AiBackendRequestError('AI backend returned no response body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawDone = false;

    for (;;) {
      const { value, done: readerDone } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }

      let separatorIndex = buffer.indexOf('\n\n');
      while (separatorIndex !== -1) {
        const rawEvent = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        separatorIndex = buffer.indexOf('\n\n');

        const event = parseSseEventData(rawEvent);
        if (!event) {
          continue;
        }
        if (typeof event.delta === 'string' && event.delta) {
          reply += event.delta;
          options.onDelta?.(event.delta);
        } else if (event.error || event.type === 'error') {
          await reader.cancel().catch(() => undefined);
          throw backendFailure(response, event, reply);
        } else if (event.done) {
          sawDone = true;
        }
      }

      if (readerDone) {
        break;
      }
    }

    if (!sawDone) {
      throw new AiBackendRequestError('AI backend stream ended unexpectedly');
    }
    return { reply, status: 'completed' };
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return { reply, status: 'aborted' };
    }
    throw error;
  }
}
