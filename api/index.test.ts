import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
    stateFilePath: null,
    enableInternalTimer: false,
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
    bundle.dispose();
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

test('cron wake-up endpoint enforces secret key and dispatches due alarms while app is closed', async () => {
  await withTestServer(async ({ baseUrl, calls, advanceClock, getNow }) => {
    // 1. Register token & schedule reminder for +30s
    await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      botToken: TEST_TOKEN,
      reminders: [
        {
          taskId: 'task_closed_app',
          taskTitle: 'Alarma con app cerrada',
          chatId: TEST_CHAT_ID,
          triggerAtMs: getNow() + 30_000,
          message: 'NOCTURNE GRIMOIRE — Alarma con app cerrada',
        },
      ],
    });

    // 2. Fetch cron config (same-origin header required)
    const cronBlocked = await apiReq(baseUrl, '/api/telegram/cron-config', 'POST', {}, false);
    assert.equal(cronBlocked.status, 403);
    const cronCfg = await apiReq(baseUrl, '/api/telegram/cron-config', 'POST', {});
    assert.equal(cronCfg.status, 200);
    const cronPath = String(cronCfg.json.cronPath || '');
    assert.match(cronPath, /^\/api\/telegram\/cron\?key=/);

    // 3. Invalid/missing cron key must be rejected with 401
    const badCron = await apiReq(baseUrl, '/api/telegram/cron?key=wrong_secret_value');
    assert.equal(badCron.status, 401);

    // 4. Advance clock past due time -> external cron GET wakes server and delivers notification
    advanceClock(35_000);
    const wakeRes = await apiReq(baseUrl, cronPath, 'GET');
    assert.equal(wakeRes.status, 200);
    assert.equal(wakeRes.json.ok, true);
    assert.equal(wakeRes.json.dispatchedNow, 1);
    assert.equal(wakeRes.json.scheduledCount, 0);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);

    // 5. Subsequent cron ping does not duplicate delivery
    const wakeAgain = await apiReq(baseUrl, cronPath, 'GET');
    assert.equal(wakeAgain.status, 200);
    assert.equal(wakeAgain.json.dispatchedNow, 0);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
  });
});

test('internal server setTimeout fires exact alarm autonomously without any client poll', async () => {
  const sentMessages: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const urlStr = String(input);
    if (urlStr.endsWith('/sendMessage')) {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      sentMessages.push(body.text || '');
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, result: { username: 'AutoBot', first_name: 'Auto' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const bundle = createTelegramAppBundle({
    fetchImpl: mockFetch,
    envBotToken: () => '',
    envChatId: () => '',
    stateFilePath: null,
    enableInternalTimer: true,
  });

  const server = http.createServer(bundle.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await apiReq(baseUrl, '/api/telegram/schedule', 'POST', {
      botToken: TEST_TOKEN,
      reminders: [
        {
          taskId: 'timer_autonomous',
          taskTitle: 'Disparo autónomo',
          chatId: TEST_CHAT_ID,
          triggerAtMs: Date.now() + 120,
          message: 'Disparo autónomo exacto',
        },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(sentMessages.length, 0);

    // Wait 300ms WITHOUT calling /tick or /status — server timer must fire on its own
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0], 'Disparo autónomo exacto');
    assert.equal(bundle.getScheduledCount(), 0);
  } finally {
    bundle.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('persisted local queue survives server restart and fires via cron wake-up', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-test-'));
  const statePath = path.join(tmpDir, 'scheduler.json');
  let fakeNow = Date.parse('2026-12-25T20:00:00.000Z');
  const sentMessages: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/sendMessage')) {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      sentMessages.push(body.text || '');
      return new Response(JSON.stringify({ ok: true, result: { message_id: 955 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, result: { username: 'PersistBot', first_name: 'Persist' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  let savedCronSecret = '';
  try {
    // Boot #1: schedule reminder for +5 min, then shut down server
    const bundle1 = createTelegramAppBundle({
      fetchImpl: mockFetch,
      nowImpl: () => fakeNow,
      envBotToken: () => '',
      envChatId: () => '',
      stateFilePath: statePath,
      enableInternalTimer: false,
    });
    savedCronSecret = bundle1.getCronSecret();
    const server1 = http.createServer(bundle1.app);
    await new Promise<void>((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const base1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

    await apiReq(base1, '/api/telegram/schedule', 'POST', {
      botToken: TEST_TOKEN,
      reminders: [
        {
          taskId: 'task_survives_restart',
          taskTitle: 'Sobrevive reinicio',
          chatId: TEST_CHAT_ID,
          triggerAtMs: fakeNow + 5 * 60_000,
          message: 'Alarma tras reinicio sin abrir la app',
        },
      ],
    });
    bundle1.dispose();
    await new Promise<void>((resolve) => server1.close(() => resolve()));

    // Boot #2: advance 6 minutes (app never reopened!) and call /api/telegram/cron
    fakeNow += 6 * 60_000;
    const bundle2 = createTelegramAppBundle({
      fetchImpl: mockFetch,
      nowImpl: () => fakeNow,
      envBotToken: () => '',
      envChatId: () => '',
      stateFilePath: statePath,
      enableInternalTimer: false,
    });
    assert.equal(bundle2.getCronSecret(), savedCronSecret);
    const server2 = http.createServer(bundle2.app);
    await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

    const wake = await apiReq(base2, `/api/telegram/cron?key=${encodeURIComponent(savedCronSecret)}`, 'GET');
    assert.equal(wake.status, 200);
    assert.equal(wake.json.dispatchedNow, 1);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0], 'Alarma tras reinicio sin abrir la app');

    bundle2.dispose();
    await new Promise<void>((resolve) => server2.close(() => resolve()));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
