import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTelegramAppBundle } from './index';

const TEST_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const TEST_CHAT_ID = '512345678';

interface CapturedTelegramCall {
  method: string;
  body: Record<string, unknown> | null;
}

async function withTestServer(
  run: (ctx: {
    baseUrl: string;
    calls: CapturedTelegramCall[];
    advanceClock: (ms: number) => void;
    getNow: () => number;
    processDue: () => Promise<number>;
  }) => Promise<void>
) {
  let fakeNow = Date.parse('2026-12-25T19:00:00.000Z');
  let nextMsgId = 700;
  const calls: CapturedTelegramCall[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const urlStr = String(input);
    const methodMatch = urlStr.match(/https:\/\/api\.telegram\.org\/bot[^/]+\/([a-zA-Z]+)$/);
    assert.ok(methodMatch, `Unexpected outbound URL: ${urlStr}`);
    const method = methodMatch[1];
    const parsedBody =
      typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, body: parsedBody });

    if (method === 'getMe') {
      return new Response(
        JSON.stringify({ ok: true, result: { username: 'NocturnePersonalBot', first_name: 'Nocturne' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'getUpdates') {
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            {
              message: {
                chat: { id: Number(TEST_CHAT_ID), type: 'private', first_name: 'Cazador', username: 'cazador' },
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'sendMessage') {
      nextMsgId += 1;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: nextMsgId, date: Math.floor(fakeNow / 1000) } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ ok: false, description: 'Unknown method' }), { status: 400 });
  };

  const bundle = createTelegramAppBundle({
    fetchImpl: mockFetch,
    nowImpl: () => fakeNow,
    envBotToken: () => '',
    envChatId: () => '',
  });

  const server = http.createServer(bundle.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run({
      baseUrl,
      calls,
      advanceClock: (ms) => {
        fakeNow += ms;
      },
      getNow: () => fakeNow,
      processDue: bundle.processDueScheduledReminders,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function apiReq(baseUrl: string, path: string, method = 'GET', body?: unknown, includeHeader = true) {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET' && includeHeader) {
    headers['X-Requested-With'] = 'NocturneGrimoire';
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('direct bot registration, chat detection, exact timer dispatch, deduplication, and cancellation flow', async () => {
  await withTestServer(async ({ baseUrl, calls, advanceClock, getNow }) => {
    // 1. CSRF header guard blocks mutation without X-Requested-With
    const blocked = await apiReq(baseUrl, '/api/telegram/session-bot', 'POST', { botToken: TEST_TOKEN }, false);
    assert.equal(blocked.status, 403);

    // 2. Register bot token directly
    const reg = await apiReq(baseUrl, '/api/telegram/session-bot', 'POST', { botToken: TEST_TOKEN });
    assert.equal(reg.status, 200);
    assert.equal(reg.json.ok, true);
    assert.equal(reg.json.botUsername, 'NocturnePersonalBot');

    // 3. Status reports connected bot and never echoes token
    const st = await apiReq(baseUrl, '/api/telegram/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.configured, true);
    assert.equal(st.json.botUsername, 'NocturnePersonalBot');
    assert.equal(JSON.stringify(st.json).includes(TEST_TOKEN), false);

    // 4. Detect Chat ID
    const detected = await apiReq(baseUrl, '/api/telegram/detect-chat', 'POST', {});
    assert.equal(detected.status, 200);
    const chats = detected.json.chats as Array<{ chatId: string }>;
    assert.equal(chats[0].chatId, TEST_CHAT_ID);

    // 5. Schedule a 10-second countdown timer
    const trigger1 = getNow() + 10_000;
    const sched = await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      reminders: [
        {
          taskId: 'timer_pomodoro',
          taskTitle: 'Prueba temporizador 10s',
          chatId: TEST_CHAT_ID,
          triggerAtMs: trigger1,
          message: 'NOCTURNE GRIMOIRE — ALARMA DE TEMPORIZADOR\nPrueba temporizador 10s',
        },
      ],
    });
    assert.equal(sched.status, 200);
    assert.equal(sched.json.scheduledCount, 1);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);

    // 6. Advance 5s -> must NOT fire early
    advanceClock(5_000);
    const tickEarly = await apiReq(baseUrl, '/api/telegram/tick', 'POST', {});
    assert.equal(tickEarly.json.dispatchedNow, 0);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);

    // 7. Advance 5s to exact trigger time -> MUST fire immediately
    advanceClock(5_000);
    const tickDue = await apiReq(baseUrl, '/api/telegram/tick', 'POST', {});
    assert.equal(tickDue.json.dispatchedNow, 1);
    assert.equal(tickDue.json.scheduledCount, 0);

    const sendCalls = calls.filter((c) => c.method === 'sendMessage');
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].body?.chat_id, TEST_CHAT_ID);
    assert.match(String(sendCalls[0].body?.text), /Prueba temporizador 10s/);

    const dispatches = tickDue.json.recentDispatches as Array<{
      taskId: string;
      deliveryStatus: string;
      triggerAtMs: number;
    }>;
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].deliveryStatus, 'enviada');

    // 8. Acknowledge dispatch & re-sync same trigger -> MUST NOT duplicate send
    await apiReq(baseUrl, '/api/telegram/dispatches/ack', 'POST', {
      items: [{ taskId: 'timer_pomodoro', triggerAtMs: trigger1 }],
    });
    await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      reminders: [
        {
          taskId: 'timer_pomodoro',
          taskTitle: 'Prueba temporizador 10s',
          chatId: TEST_CHAT_ID,
          triggerAtMs: trigger1,
          message: 'NOCTURNE GRIMOIRE — ALARMA DE TEMPORIZADOR\nPrueba temporizador 10s',
        },
      ],
    });
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);

    // 9. Reschedule same task to a NEW alarm time, then cancel via empty array -> MUST NOT fire
    const trigger2 = getNow() + 20_000;
    await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      reminders: [
        {
          taskId: 'timer_pomodoro',
          taskTitle: 'Segunda alarma',
          chatId: TEST_CHAT_ID,
          triggerAtMs: trigger2,
          message: 'Segunda alarma',
        },
      ],
    });
    const cleared = await apiReq(baseUrl, '/api/telegram/schedule', 'POST', { reminders: [] });
    assert.equal(cleared.json.scheduledCount, 0);

    advanceClock(25_000);
    await apiReq(baseUrl, '/api/telegram/tick', 'POST', {});
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
  });
});

test('server transparently re-hydrates saved botToken after cold restart', async () => {
  await withTestServer(async ({ baseUrl, calls, getNow }) => {
    // Server starts empty (simulating restart) — client sends botToken with schedule
    const sched = await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      botToken: TEST_TOKEN,
      reminders: [
        {
          taskId: 'task_rehydrate',
          taskTitle: 'Alarma tras reinicio',
          chatId: TEST_CHAT_ID,
          triggerAtMs: getNow(), // due immediately
          message: 'Alarma tras reinicio',
        },
      ],
    });
    assert.equal(sched.status, 200);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
  });
});
