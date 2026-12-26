import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCalendarGrid,
  buildCastleMapNodes,
  calculateLevelFromXp,
  computeHudStats,
  computeTaskReminderTriggerMs,
  filterAndSortTasks,
  findDueReminderTasks,
  formatLiveCountdown,
  formatTelegramQuickTimer,
  formatTelegramTaskReminder,
  isSafeHttpUrl,
  isSafeImageSource,
  normalizeHttpUrl,
  shouldAutoScheduleTaskReminder,
  validateCategoryInput,
  validateTaskInput,
  validateTaskLinkInput,
  validateTelegramBotToken,
  validateTelegramChatId,
} from './grimoireLogic';
import { parseApiResponse } from './telegramApi';
import type { TaskCategory, TaskItem } from '../types/grimoire';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');

const sampleCategories: TaskCategory[] = [
  {
    id: 'cat_trabajo',
    ownerId: 'local',
    name: 'Trabajo',
    description: 'Proyectos y entregas',
    sigil: 'blade',
    color: '#9E1B24',
    wingCode: 'ALA I',
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  },
  {
    id: 'cat_estudios',
    ownerId: 'local',
    name: 'Estudios',
    description: 'Lecturas e investigación',
    sigil: 'grimoire',
    color: '#3B82C4',
    wingCode: 'ALA II',
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  },
];

const sampleTasks: TaskItem[] = [
  {
    id: 'task_1',
    ownerId: 'local',
    entryNumber: 1,
    title: 'Enviar reporte mensual',
    notes: 'Incluir métricas del trimestre',
    categoryId: 'cat_trabajo',
    priority: 'critica',
    status: 'pendiente',
    dueAt: '2026-12-24T10:00:00.000Z',
    reminderEnabled: true,
    notified: false,
    xpReward: 180,
    links: [{ id: 'l1', title: 'Panel KPI', url: 'https://example.com/kpi' }],
    images: [],
    createdAt: '2026-12-23T10:00:00.000Z',
    updatedAt: '2026-12-23T10:00:00.000Z',
  },
  {
    id: 'task_2',
    ownerId: 'local',
    entryNumber: 2,
    title: 'Estudiar capítulo 4',
    notes: 'Repasar arquitectura',
    categoryId: 'cat_estudios',
    priority: 'alta',
    status: 'completada',
    dueAt: '2026-12-24T18:00:00.000Z',
    reminderEnabled: false,
    notified: false,
    xpReward: 110,
    links: [],
    images: [],
    createdAt: '2026-12-23T11:00:00.000Z',
    updatedAt: '2026-12-24T09:00:00.000Z',
  },
  {
    id: 'task_3',
    ownerId: 'local',
    entryNumber: 3,
    title: 'Preparar reunión',
    notes: 'Revisar agenda del equipo',
    categoryId: 'cat_trabajo',
    priority: 'media',
    status: 'pendiente',
    dueAt: '2026-12-24T12:20:00.000Z',
    reminderEnabled: true,
    notified: false,
    xpReward: 65,
    links: [],
    images: [],
    createdAt: '2026-12-23T12:00:00.000Z',
    updatedAt: '2026-12-23T12:00:00.000Z',
  },
];

test('calculateLevelFromXp scales monotonically across levels', () => {
  const lv1 = calculateLevelFromXp(0);
  assert.equal(lv1.level, 1);
  assert.equal(lv1.nextLevelXp, 150);

  const lv2 = calculateLevelFromXp(150);
  assert.equal(lv2.level, 2);
  assert.equal(lv2.xpIntoLevel, 0);
  assert.equal(lv2.nextLevelXp, 225);
});

test('computeHudStats accurately computes HP penalty, XP, and status', () => {
  const stats = computeHudStats(sampleTasks, 0, true, NOW);
  assert.equal(stats.completedCount, 1);
  assert.equal(stats.pendingCount, 2);
  assert.equal(stats.overdueCount, 1);
  assert.equal(stats.xp, 110);
  assert.equal(stats.statusLabel, 'ALERTA');
  assert.equal(stats.hpCurrent, stats.hpMax - 42);
});

test('buildCastleMapNodes marks cleared rooms when all category tasks are completed', () => {
  const rooms = buildCastleMapNodes(sampleCategories, sampleTasks, NOW);
  assert.equal(rooms.length, 2);
  assert.equal(rooms[0].cleared, false);
  assert.equal(rooms[1].cleared, true);
});

test('filterAndSortTasks prioritizes overdue pending tasks and filters by category and search', () => {
  const all = filterAndSortTasks(
    sampleTasks,
    { statusFilter: 'todas', categoryId: 'todas', searchQuery: '', priorityFilter: 'todas' },
    NOW
  );
  assert.equal(all[0].id, 'task_1');
  assert.equal(all[1].id, 'task_3');
  assert.equal(all[2].id, 'task_2');
});

test('findDueReminderTasks selects pending unnotified tasks inside trigger window', () => {
  const due = findDueReminderTasks(sampleTasks, 30, NOW);
  assert.deepEqual(
    due.map((t) => t.id),
    ['task_1', 'task_3']
  );
});

test('per-task alarm offset overrides default offset and respects grace window', () => {
  const exactTimerTask: TaskItem = {
    ...sampleTasks[2],
    dueAt: new Date(NOW + 120_000).toISOString(), // 2 min from now
    reminderOffsetMinutes: 0,
    reminderMode: 'temporizador',
  };
  // Even if default offset is 30 min, per-task offset 0 fires exactly at dueAt
  assert.equal(computeTaskReminderTriggerMs(exactTimerTask, 30), NOW + 120_000);
  assert.equal(shouldAutoScheduleTaskReminder(exactTimerTask, 30, NOW), true);

  // Ancient overdue task (2 hours ago) should NOT spam when connecting bot
  assert.equal(shouldAutoScheduleTaskReminder(sampleTasks[0], 0, NOW), false);

  // Just-due alarm (1 minute ago, inside 5 min grace) SHOULD still fire
  const justDueTask: TaskItem = {
    ...sampleTasks[2],
    dueAt: new Date(NOW - 60_000).toISOString(),
    reminderOffsetMinutes: 0,
  };
  assert.equal(shouldAutoScheduleTaskReminder(justDueTask, 0, NOW), true);
});

test('formatLiveCountdown formats seconds, minutes, hours, and days cleanly', () => {
  assert.equal(formatLiveCountdown(NOW - 5000, NOW), '00:00');
  assert.equal(formatLiveCountdown(NOW + 45_000, NOW), '00:45');
  assert.equal(formatLiveCountdown(NOW + 299_000, NOW), '04:59');
  assert.equal(formatLiveCountdown(NOW + (2 * 3600 + 15 * 60 + 9) * 1000, NOW), '02:15:09');
  assert.equal(formatLiveCountdown(NOW + (26 * 3600 + 5 * 60) * 1000, NOW), '1d 02h 05m');
});

test('URL and image validation permits IndexedDB vault URLs and blocks unsafe schemes', () => {
  assert.equal(isSafeHttpUrl('https://example.com/page'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(normalizeHttpUrl('github.com/castlevania'), 'https://github.com/castlevania');
  assert.equal(validateTaskLinkInput('javascript:void(0)', 'Bad') !== null, true);
  assert.equal(validateTaskLinkInput('https://example.com', 'Good'), null);
  assert.equal(isSafeImageSource('idb://img_abc123_xyz'), true);
  assert.equal(isSafeImageSource('idb://../../etc/passwd'), false);
  assert.equal(isSafeImageSource('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), true);
  assert.equal(isSafeImageSource('data:image/svg+xml;base64,PHN2Zz4='), false);
});

test('buildCalendarGrid generates 42-cell month grid with tasks grouped by date', () => {
  const cells = buildCalendarGrid(2026, 11, sampleTasks, new Date('2026-12-24T12:00:00'));
  assert.equal(cells.length, 42);
  const dec24 = cells.find((c) => c.dateKey === '2026-12-24');
  assert.ok(dec24);
  assert.equal(dec24.isToday, true);
  assert.ok(dec24.tasks.length >= 2);
});

test('validation helpers enforce local grimoire and Telegram constraints strictly', () => {
  assert.ok(validateTaskInput({ title: '   ', notes: '', categoryId: 'cat_trabajo', dueAt: '' }));
  assert.equal(
    validateTaskInput({ title: 'Comprar café', notes: 'En grano', categoryId: 'cat_trabajo', dueAt: '' }),
    null
  );
  assert.ok(
    validateCategoryInput({ name: '', description: '', color: '#9E1B24', sigil: 'crest', wingCode: 'ALA I' })
  );
  assert.ok(validateTelegramChatId('abc123'));
  assert.equal(validateTelegramChatId('987654321'), null);
  assert.ok(validateTelegramBotToken('not-a-token'));
  assert.equal(validateTelegramBotToken('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), null);
});

test('formatTelegramTaskReminder and formatTelegramQuickTimer format messages accurately', () => {
  const msg = formatTelegramTaskReminder(sampleTasks[0], 'Trabajo', NOW);
  assert.match(msg, /TAREA VENCIDA/);
  assert.match(msg, /Enlaces guardados:/);
  assert.match(msg, /https:\/\/example\.com\/kpi/);

  const timerMsg = formatTelegramQuickTimer({
    id: 'timer_1',
    label: 'Descanso Pomodoro',
    durationSec: 90,
    triggerAtMs: NOW + 90_000,
    createdAt: new Date(NOW).toISOString(),
    fired: false,
  });
  assert.match(timerMsg, /ALARMA DE TEMPORIZADOR/);
  assert.match(timerMsg, /Descanso Pomodoro/);
  assert.match(timerMsg, /1 min 30 s/);
});

function mockResponse(opts: {
  ok: boolean;
  status: number;
  body: string;
  contentType?: string;
  redirected?: boolean;
}) {
  return {
    ok: opts.ok,
    status: opts.status,
    redirected: opts.redirected ?? false,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? (opts.contentType ?? '') : null),
    },
    text: async () => opts.body,
  };
}

test('parseApiResponse safely handles HTML, auth redirects, 503, and JSON errors without SyntaxError', async () => {
  const htmlRes = await parseApiResponse(
    mockResponse({
      ok: true,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body>SPA</body></html>',
    })
  );
  assert.equal(htmlRes.ok, false);
  assert.equal(htmlRes.kind, 'non_json');
  assert.doesNotMatch(htmlRes.error || '', /expected pattern/i);

  const authRes = await parseApiResponse(
    mockResponse({
      ok: true,
      status: 200,
      redirected: true,
      contentType: 'text/html',
      body: '<html>Sign in</html>',
    })
  );
  assert.equal(authRes.ok, false);
  assert.equal(authRes.kind, 'auth_redirect');
  assert.match(authRes.error || '', /sesión/i);

  const restartRes = await parseApiResponse(
    mockResponse({
      ok: false,
      status: 503,
      contentType: 'text/html',
      body: '<html>503 Service Unavailable</html>',
    })
  );
  assert.equal(restartRes.ok, false);
  assert.equal(restartRes.kind, 'server_unavailable');

  const apiErr = await parseApiResponse(
    mockResponse({
      ok: false,
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'Chat ID inválido.' }),
    })
  );
  assert.equal(apiErr.ok, false);
  assert.equal(apiErr.kind, 'api_error');
  assert.equal(apiErr.error, 'Chat ID inválido.');

  const apiOk = await parseApiResponse<{ ok: boolean; botUsername: string }>(
    mockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, botUsername: 'NocturneGrimbot' }),
    })
  );
  assert.equal(apiOk.ok, true);
  assert.equal(apiOk.data?.botUsername, 'NocturneGrimbot');
});
