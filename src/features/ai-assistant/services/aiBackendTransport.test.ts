import test from 'node:test';
import { createLink } from '@/core/robot';
import type { RobotState } from '@/types';
import { runRobotInspection } from './aiService.ts';
import { sendConversationTurnStream } from './conversationService.ts';
import { resolveModificationProposal } from '../utils/resolveModificationProposal.ts';
import assert from 'node:assert/strict';

import {
  AiBackendRequestError,
  AiBackendRateLimitError,
  isAiBackendEnabled,
  requestAiBackendContent,
  setAiBackendAuthTokenProvider,
  streamAiBackendChat,
} from './aiBackendTransport.ts';

const BACKEND_URL = 'https://backend.test/api/ai/urdf-studio';

const withBackendEnv = async (fn: () => Promise<void> | void): Promise<void> => {
  const previous = process.env.AI_BACKEND_URL;
  process.env.AI_BACKEND_URL = `${BACKEND_URL}/`;
  try {
    await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.AI_BACKEND_URL;
    } else {
      process.env.AI_BACKEND_URL = previous;
    }
  }
};

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

const withFetch = async (
  impl: (url: string, init: RequestInit) => Promise<unknown>,
  fn: (requests: CapturedRequest[]) => Promise<void> | void,
): Promise<void> => {
  const previousFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const captured = { url: String(url), init: init ?? {} };
    requests.push(captured);
    return impl(captured.url, captured.init);
  }) as typeof fetch;
  try {
    await fn(requests);
  } finally {
    globalThis.fetch = previousFetch;
  }
};

const jsonResponse = (status: number, payload: unknown): unknown => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
});

const sseBody = (chunks: string[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
};

test('isAiBackendEnabled reflects the backend URL env', async () => {
  assert.equal(isAiBackendEnabled(), false);
  await withBackendEnv(() => {
    assert.equal(isAiBackendEnabled(), true);
  });
});

test('requestAiBackendContent posts JSON and returns data.content', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => jsonResponse(200, { success: true, data: { content: '{"a":1}' } }),
      async (requests) => {
        const content = await requestAiBackendContent('/generate', { prompt: 'hi' });
        assert.equal(content, '{"a":1}');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `${BACKEND_URL}/generate`);
        assert.equal(requests[0].init.method, 'POST');
        assert.equal(JSON.parse(String(requests[0].init.body)).prompt, 'hi');
        const headers = requests[0].init.headers as Record<string, string>;
        assert.equal(headers['Content-Type'], 'application/json');
        assert.equal(headers.Authorization, undefined);
      },
    ),
  );
});

test('requestAiBackendContent attaches the registered auth token as Bearer', async () => {
  setAiBackendAuthTokenProvider(() => 'jwt-token');
  try {
    await withBackendEnv(() =>
      withFetch(
        async () => jsonResponse(200, { success: true, data: { content: 'ok' } }),
        async (requests) => {
          await requestAiBackendContent('/inspect', { robot: {} });
          const headers = requests[0].init.headers as Record<string, string>;
          assert.equal(headers.Authorization, 'Bearer jwt-token');
        },
      ),
    );
  } finally {
    setAiBackendAuthTokenProvider(null);
  }
});

test('requestAiBackendContent surfaces backend error messages with status', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => jsonResponse(401, { success: false, message: 'JWT Bearer token required' }),
      async () => {
        await assert.rejects(
          requestAiBackendContent('/generate', { prompt: 'hi' }),
          (error: unknown) => {
            assert.ok(error instanceof AiBackendRequestError);
            assert.equal(error.message, 'JWT Bearer token required');
            assert.equal(error.status, 401);
            return true;
          },
        );
      },
    ),
  );
});

test('requestAiBackendContent rejects empty content', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => jsonResponse(200, { success: true, data: { content: '' } }),
      async () => {
        await assert.rejects(
          requestAiBackendContent('/generate', { prompt: 'hi' }),
          AiBackendRequestError,
        );
      },
    ),
  );
});

test('streamAiBackendChat forwards deltas and resolves on done', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => ({
        ok: true,
        status: 200,
        body: sseBody([
          'data: {"delta":"你好"}\n\n',
          'data: {"del',
          'ta":"，世界"}\n\ndata: {"done":true}\n\n',
        ]),
        json: async () => null,
      }),
      async (requests) => {
        const deltas: string[] = [];
        const result = await streamAiBackendChat(
          { userMessage: 'hi' },
          { onDelta: (delta) => deltas.push(delta) },
        );
        assert.equal(requests[0].url, `${BACKEND_URL}/chat`);
        assert.deepEqual(deltas, ['你好', '，世界']);
        assert.deepEqual(result, { reply: '你好，世界', status: 'completed' });
      },
    ),
  );
});

test('streamAiBackendChat throws on protocol error events', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => ({
        ok: true,
        status: 200,
        body: sseBody(['data: {"delta":"部分"}\n\n', 'data: {"error":"provider exploded"}\n\n']),
        json: async () => null,
      }),
      async () => {
        await assert.rejects(streamAiBackendChat({ userMessage: 'hi' }), (error: unknown) => {
          assert.ok(error instanceof AiBackendRequestError);
          assert.equal(error.message, 'provider exploded');
          return true;
        });
      },
    ),
  );
});

test('streamAiBackendChat throws when the stream ends without done', async () => {
  await withBackendEnv(() =>
    withFetch(
      async () => ({
        ok: true,
        status: 200,
        body: sseBody(['data: {"delta":"半截"}\n\n']),
        json: async () => null,
      }),
      async () => {
        await assert.rejects(streamAiBackendChat({ userMessage: 'hi' }), AiBackendRequestError);
      },
    ),
  );
});

test('streamAiBackendChat returns the partial reply when aborted', async () => {
  const controller = new AbortController();
  const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const encoder = new TextEncoder();
  let pullCount = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(streamController) {
      pullCount += 1;
      if (pullCount === 1) {
        streamController.enqueue(encoder.encode('data: {"delta":"第一段"}\n\n'));
        return;
      }
      throw abortError;
    },
  });

  await withBackendEnv(() =>
    withFetch(
      async () => ({ ok: true, status: 200, body, json: async () => null }),
      async () => {
        const result = await streamAiBackendChat(
          { userMessage: 'hi' },
          {
            signal: controller.signal,
            onDelta: () => controller.abort(),
          },
        );
        assert.deepEqual(result, { reply: '第一段', status: 'aborted' });
      },
    ),
  );
});

test('managed generation and inspection localize 429 and legacy 502 without exposing provider details', async () => {
  await withBackendEnv(async () => {
    for (const [status, message, seconds] of [
      [429, 'Too many attempts. Please try again later.', '45'],
      [502, 'AI request failed: Error code: 429 - PRIVATE', '45'],
      [502, 'AI request failed: model_rate_limit', 'invalid'],
    ] as const) {
      await withFetch(
        async () =>
          Response.json(
            { success: false, message },
            { status, headers: { 'Retry-After': seconds } },
          ),
        async (requests) => {
          for (const path of ['/generate', '/inspect']) {
            await assert.rejects(requestAiBackendContent(path, {}), (error: unknown) => {
              assert.ok(error instanceof AiBackendRateLimitError);
              assert.equal(error.status, status);
              assert.equal(error.retryAfter, seconds === '45' ? 45 : undefined);
              assert.match(error.localizedMessage('zh'), seconds === '45' ? /45 秒/ : /稍后重试/);
              assert.match(error.localizedMessage('en'), /busy/);
              assert.doesNotMatch(error.message, /PRIVATE|Too many attempts|model_rate_limit/);
              return true;
            });
          }
          assert.equal(requests.length, 2);
        },
      );
    }
  });
});

test('managed chat retains streamed text and accepts both structured and legacy rate errors', async () => {
  await withBackendEnv(async () => {
    for (const error of [
      { code: 'rate_limit_exceeded', message: 'PRIVATE', retryAfter: 16 },
      'Error code: 429 - PRIVATE',
    ]) {
      await withFetch(
        async () =>
          new Response('data: {"delta":"draft"}\n\ndata: ' + JSON.stringify({ error }) + '\n\n'),
        async () => {
          await assert.rejects(streamAiBackendChat({}), (failure: unknown) => {
            assert.ok(failure instanceof AiBackendRateLimitError);
            assert.equal(failure.partialReply, 'draft');
            assert.equal(failure.retryAfter, typeof error === 'string' ? undefined : 16);
            assert.doesNotMatch(failure.localizedMessage('en'), /PRIVATE/);
            return true;
          });
        },
      );
    }
  });
});

test('unrelated 502 failures and account errors are not model throttling', async () => {
  await withBackendEnv(async () => {
    for (const [status, message] of [
      [502, 'attempt 429 failed'],
      [401, 'Error code: 429'],
    ] as const) {
      await withFetch(
        async () => Response.json({ message }, { status }),
        async () => {
          await assert.rejects(streamAiBackendChat({}), (failure: unknown) => {
            assert.ok(failure instanceof AiBackendRequestError);
            assert.ok(!(failure instanceof AiBackendRateLimitError));
            assert.equal(failure.message, message);
          assert.doesNotMatch(failure.localizedMessage('zh'), /429|繁忙/);
            return true;
          });
        },
      );
    }
  });
});

test('managed failures leave the robot unchanged, include a localized wait and retain partial chat', async () => {
  const robot: RobotState = {
    name: 'test',
    rootLinkId: 'base',
    links: { base: createLink({ id: 'base', name: 'base' }) },
    joints: {},
    selection: { type: null, id: null },
  };
  const before = structuredClone(robot);
  const signal = new AbortController().signal;
  await withBackendEnv(() =>
    withFetch(
      async (url) => {
        if (url.endsWith('/chat'))
          return new Response(
            'data: {"delta":"draft"}\n\ndata: {"error":{"code":"rate_limit_exceeded","message":"PRIVATE","retryAfter":23}}\n\n',
          );
        return Response.json(
          { success: false, code: 'model_rate_limit', message: 'PRIVATE' },
          { status: 429, headers: { 'Retry-After': '23' } },
        );
      },
      async (requests) => {
        const proposal = await resolveModificationProposal({
          message: 'rename the base',
          currentRobot: robot,
          robotData: robot,
          motorLibrary: {},
          lang: 'zh',
          signal,
        });
        assert.equal(proposal.kind, 'no-change');
        const report = await runRobotInspection(robot, undefined, 'zh', { signal });
        const chat = await sendConversationTurnStream({
          lang: 'zh',
          userMessage: 'describe the base',
          context: 'robot',
          mode: 'general',
          signal,
        });
        for (const message of [
          proposal.explanation,
          report?.summary,
          report?.issues[0]?.description,
          chat.error?.message,
        ]) {
          assert.match(message ?? '', /23 秒/);
          assert.doesNotMatch(message ?? '', /PRIVATE|429/);
        }
        assert.equal(chat.status, 'error');
        assert.equal(chat.reply, 'draft');
        assert.equal(requests.length, 3);
        assert.deepEqual(robot, before);
      },
    ),
  );
});
