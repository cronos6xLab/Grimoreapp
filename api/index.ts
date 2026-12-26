import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TELEGRAM_TOKEN_REGEX = /^\d{5,16}:[A-Za-z0-9_-]{20,80}$/;
const TELEGRAM_CHAT_ID_REGEX = /^-?[0-9]{5,20}$/;
const TASK_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const QSTASH_TOKEN_REGEX = /^[A-Za-z0-9._~+/=-]{20,512}$/;
const QSTASH_MESSAGE_ID_REGEX = /^[a-zA-Z0-9_-]{4,128}$/;
const ALLOWED_QSTASH_ORIGINS = [
  'https://qstash-us-east-1.upstash.io',
  'https://qstash.upstash.io',
  'https://qstash-eu-central-1.upstash.io',
] as const;
const QSTASH_MAX_DELAY_MS = 7 * 24 * 3600_000 - 60_000;

interface BotIdentity {
  username: string | null;
  firstName: string | null;
}

interface ScheduledReminder {
  taskId: string;
  taskTitle: string;
  chatId: string;
  triggerAtMs: number;
  message: string;
  sent: boolean;
  attempts: number;
  qstashMessageId?: string | null;
  qstashRegionUrl?: string | null;
}

export interface DispatchedReminder {
  taskId: string;
  taskTitle: string;
  chatId: string;
  triggerAtMs: number;
  messageId: number | null;
  sentAt: string;
  deliveryStatus: 'enviada' | 'error';
  detail: string;
}

export interface TelegramAppOptions {
  fetchImpl?: typeof fetch;
  nowImpl?: () => number;
  envBotToken?: () => string | undefined;
  envChatId?: () => string | undefined;
  envCronSecret?: () => string | undefined;
  envQStashToken?: () => string | undefined;
  envQStashUrl?: () => string | undefined;
  /** Path for local runtime persistence across restarts; pass null to disable disk I/O in tests */
  stateFilePath?: string | null;
  /** Enable exact internal setTimeout scheduling (defaults to true) */
  enableInternalTimer?: boolean;
}

export interface TelegramAppBundle {
  app: Express;
  processDueScheduledReminders: () => Promise<number>;
  getScheduledCount: () => number;
  getCronSecret: () => string;
  dispose: () => void;
}

function stripEnvValue(raw?: string): string {
  if (!raw) return '';
  let val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function normalizeBotToken(raw?: string): string {
  const cleaned = stripEnvValue(raw);
  return cleaned.replace(/^bot(?=\d{5,16}:)/i, '');
}

function maskChatId(chatId: string): string {
  if (chatId.length <= 4) return '••••';
  return `${'•'.repeat(Math.max(2, chatId.length - 4))}${chatId.slice(-4)}`;
}

const MAX_REMINDERS_PER_QUEUE = 100;
const MAX_SSE_CLIENTS = 10;
const SSE_MAX_LIFETIME_MS = 4 * 60_000;
const DEFAULT_STATE_FILE = path.join(
  os.tmpdir(),
  'nocturne-grimoire-private',
  'scheduler-state.json'
);

interface PersistedSchedulerState {
  cronSecret?: string;
  sessionBotToken?: string | null;
  sessionQStashToken?: string | null;
  sessionQStashUrl?: string | null;
  scheduledReminders?: ScheduledReminder[];
  acknowledgedTriggers?: Array<[string, number]>;
  lastCronPingAt?: string | null;
}

function normalizeQStashOrigin(raw?: string): string | null | 'INVALID' {
  const cleaned = stripEnvValue(raw).replace(/\/+$/, '');
  if (!cleaned || cleaned.toLowerCase() === 'auto') return null;
  const lowered = cleaned.toLowerCase();
  for (const allowed of ALLOWED_QSTASH_ORIGINS) {
    if (lowered === allowed) return allowed;
  }
  return 'INVALID';
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createTelegramAppBundle(options?: TelegramAppOptions): TelegramAppBundle {
  const fetchFn = options?.fetchImpl ?? fetch;
  const nowFn = options?.nowImpl ?? (() => Date.now());
  const readEnvBotToken = options?.envBotToken ?? (() => process.env.TELEGRAM_BOT_TOKEN);
  const readEnvChatId = options?.envChatId ?? (() => process.env.TELEGRAM_CHAT_ID);
  const readEnvCronSecret = options?.envCronSecret ?? (() => process.env.TELEGRAM_CRON_SECRET);
  const readEnvQStashToken = options?.envQStashToken ?? (() => process.env.QSTASH_TOKEN);
  const readEnvQStashUrl = options?.envQStashUrl ?? (() => process.env.QSTASH_URL);
  const stateFilePath =
    options && 'stateFilePath' in options ? options.stateFilePath : DEFAULT_STATE_FILE;
  const enableInternalTimer = options?.enableInternalTimer ?? true;

  // Per-instance runtime state (never echoed to clients)
  let sessionBotToken: string | null = null;
  let sessionQStashToken: string | null = null;
  let sessionQStashUrl: string | null = null;
  let cachedIdentity: { tokenFingerprint: string; identity: BotIdentity } | null = null;
  let cronSecret: string = '';
  let lastCronPingAt: string | null = null;
  const scheduledReminders = new Map<string, ScheduledReminder>();
  const dispatchedReminders = new Map<string, DispatchedReminder>();
  const acknowledgedTriggers = new Map<string, number>();
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();
  const sseClients = new Set<Response>();
  let nextTimerHandle: ReturnType<typeof setTimeout> | null = null;
  let processingInFlight: Promise<number> | null = null;

  function loadPersistedState(): void {
    const envSecret = stripEnvValue(readEnvCronSecret());
    if (stateFilePath) {
      try {
        if (fs.existsSync(stateFilePath)) {
          const raw = fs.readFileSync(stateFilePath, 'utf8');
          const parsed = JSON.parse(raw) as PersistedSchedulerState;
          if (typeof parsed.cronSecret === 'string' && parsed.cronSecret.length >= 16) {
            cronSecret = parsed.cronSecret;
          }
          if (
            typeof parsed.sessionBotToken === 'string' &&
            TELEGRAM_TOKEN_REGEX.test(parsed.sessionBotToken)
          ) {
            sessionBotToken = parsed.sessionBotToken;
          }
          if (
            typeof parsed.sessionQStashToken === 'string' &&
            QSTASH_TOKEN_REGEX.test(parsed.sessionQStashToken)
          ) {
            sessionQStashToken = parsed.sessionQStashToken;
          }
          if (typeof parsed.sessionQStashUrl === 'string') {
            const normUrl = normalizeQStashOrigin(parsed.sessionQStashUrl);
            if (normUrl && normUrl !== 'INVALID') {
              sessionQStashUrl = normUrl;
            }
          }
          if (typeof parsed.lastCronPingAt === 'string') {
            lastCronPingAt = parsed.lastCronPingAt;
          }
          if (Array.isArray(parsed.scheduledReminders)) {
            const cutoff = nowFn() - 60 * 60_000;
            for (const item of parsed.scheduledReminders.slice(0, MAX_REMINDERS_PER_QUEUE)) {
              if (
                item &&
                typeof item.taskId === 'string' &&
                TASK_ID_REGEX.test(item.taskId) &&
                typeof item.chatId === 'string' &&
                TELEGRAM_CHAT_ID_REGEX.test(item.chatId) &&
                typeof item.message === 'string' &&
                item.message.trim() &&
                typeof item.triggerAtMs === 'number' &&
                Number.isFinite(item.triggerAtMs) &&
                item.triggerAtMs >= cutoff &&
                !item.sent
              ) {
                const msgId =
                  typeof item.qstashMessageId === 'string' &&
                  QSTASH_MESSAGE_ID_REGEX.test(item.qstashMessageId)
                    ? item.qstashMessageId
                    : null;
                const regionUrl =
                  typeof item.qstashRegionUrl === 'string'
                    ? normalizeQStashOrigin(item.qstashRegionUrl)
                    : null;
                scheduledReminders.set(item.taskId, {
                  taskId: item.taskId,
                  taskTitle:
                    typeof item.taskTitle === 'string'
                      ? item.taskTitle.slice(0, 120)
                      : 'Alarma programada',
                  chatId: item.chatId,
                  triggerAtMs: item.triggerAtMs,
                  message: item.message.slice(0, 2000),
                  sent: false,
                  attempts: typeof item.attempts === 'number' ? item.attempts : 0,
                  qstashMessageId: msgId,
                  qstashRegionUrl: regionUrl && regionUrl !== 'INVALID' ? regionUrl : null,
                });
              }
            }
          }
          if (Array.isArray(parsed.acknowledgedTriggers)) {
            for (const pair of parsed.acknowledgedTriggers.slice(-500)) {
              if (
                Array.isArray(pair) &&
                pair.length === 2 &&
                typeof pair[0] === 'string' &&
                TASK_ID_REGEX.test(pair[0]) &&
                typeof pair[1] === 'number' &&
                Number.isFinite(pair[1])
              ) {
                acknowledgedTriggers.set(pair[0], pair[1]);
              }
            }
          }
        }
      } catch {
        // Ignore corrupted or inaccessible local state file
      }
    }
    if (envSecret && envSecret.length >= 16) {
      cronSecret = envSecret;
    } else if (!cronSecret) {
      cronSecret = crypto.randomBytes(24).toString('hex');
      persistState();
    }
  }

  function persistState(): void {
    if (!stateFilePath) return;
    try {
      const dir = path.dirname(stateFilePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload: PersistedSchedulerState = {
        cronSecret,
        sessionBotToken,
        sessionQStashToken,
        sessionQStashUrl,
        lastCronPingAt,
        scheduledReminders: Array.from(scheduledReminders.values()).filter((r) => !r.sent),
        acknowledgedTriggers: Array.from(acknowledgedTriggers.entries()).slice(-500),
      };
      const tmpPath = `${stateFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmpPath, stateFilePath);
    } catch {
      // Ignore read-only filesystem errors (e.g., serverless environments)
    }
  }

  function getActiveQStashConfig(): { token: string; regionUrl: string } | null {
    if (sessionQStashToken && QSTASH_TOKEN_REGEX.test(sessionQStashToken)) {
      return {
        token: sessionQStashToken,
        regionUrl: sessionQStashUrl || 'https://qstash.upstash.io',
      };
    }
    const envToken = stripEnvValue(readEnvQStashToken());
    if (envToken && QSTASH_TOKEN_REGEX.test(envToken)) {
      const normEnvUrl = normalizeQStashOrigin(readEnvQStashUrl());
      return {
        token: envToken,
        regionUrl: normEnvUrl && normEnvUrl !== 'INVALID' ? normEnvUrl : 'https://qstash.upstash.io',
      };
    }
    return null;
  }

  function maybeRehydrateQStash(rawToken: unknown, rawUrl?: unknown): void {
    if (typeof rawToken !== 'string') return;
    const cleaned = stripEnvValue(rawToken);
    if (!QSTASH_TOKEN_REGEX.test(cleaned)) return;
    const normUrl = typeof rawUrl === 'string' ? normalizeQStashOrigin(rawUrl) : null;
    if (normUrl === 'INVALID') return;
    const nextUrl = normUrl || sessionQStashUrl || 'https://qstash.upstash.io';
    if (sessionQStashToken !== cleaned || sessionQStashUrl !== nextUrl) {
      sessionQStashToken = cleaned;
      sessionQStashUrl = nextUrl;
      persistState();
    }
  }

  async function validateQStashCredentials(
    token: string,
    preferredOrigin: string | null
  ): Promise<{ ok: boolean; regionUrl?: string; error?: string }> {
    const candidates = preferredOrigin ? [preferredOrigin] : [...ALLOWED_QSTASH_ORIGINS];
    for (const origin of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const res = await fetchFn(`${origin}/v2/schedules`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (res.ok) {
          return { ok: true, regionUrl: origin };
        }
      } catch {
        // Try next region candidate
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      ok: false,
      error:
        'Upstash QStash rechazó el token o la región no coincide. Copia QSTASH_TOKEN desde console.upstash.com (sección QStash).',
    };
  }

  async function publishToQStash(
    qstash: { token: string; regionUrl: string },
    botToken: string,
    payload: {
      dedupKey: string;
      chatId: string;
      text: string;
      triggerAtMs: number;
    }
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    if (!TELEGRAM_TOKEN_REGEX.test(botToken)) {
      return { ok: false, error: 'Token de Telegram inválido.' };
    }
    const targetTelegramUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    const publishUrl = `${qstash.regionUrl}/v2/publish/${targetTelegramUrl}`;
    const notBeforeSec = Math.floor(payload.triggerAtMs / 1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const res = await fetchFn(publishUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${qstash.token}`,
          'Content-Type': 'application/json',
          'Upstash-Not-Before': String(notBeforeSec),
          'Upstash-Retries': '2',
          'Upstash-Deduplication-Id': payload.dedupKey.slice(0, 120),
        },
        body: JSON.stringify({
          chat_id: payload.chatId,
          text: payload.text,
          disable_web_page_preview: true,
          disable_notification: false,
        }),
        signal: controller.signal,
      });
      const rawText = await res.text();
      let parsed: { messageId?: string; error?: string } | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as { messageId?: string; error?: string }) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok || !parsed?.messageId) {
        return {
          ok: false,
          error: parsed?.error || `QStash respondió con error (${res.status}).`,
        };
      }
      return { ok: true, messageId: parsed.messageId };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        error: isAbort
          ? 'Tiempo de espera agotado al contactar Upstash QStash.'
          : 'No se pudo conectar con Upstash QStash.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function cancelQStashMessage(
    messageId?: string | null,
    regionUrlOverride?: string | null
  ): Promise<void> {
    if (!messageId || !QSTASH_MESSAGE_ID_REGEX.test(messageId)) return;
    const active = getActiveQStashConfig();
    if (!active) return;
    const normOverride = regionUrlOverride ? normalizeQStashOrigin(regionUrlOverride) : null;
    const baseUrl =
      normOverride && normOverride !== 'INVALID' ? normOverride : active.regionUrl;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      await fetchFn(`${baseUrl}/v2/messages/${encodeURIComponent(messageId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${active.token}` },
        signal: controller.signal,
      });
    } catch {
      // Best-effort cancel (message may have already been delivered)
    } finally {
      clearTimeout(timer);
    }
  }

  function broadcastSseSync(): void {
    if (sseClients.size === 0) return;
    const activeEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
    const activeQStash = getActiveQStashConfig();
    const data = JSON.stringify({
      scheduledCount: activeEntries.length,
      scheduledIds: activeEntries.map((r) => r.taskId),
      cloudScheduledIds: activeEntries.filter((r) => Boolean(r.qstashMessageId)).map((r) => r.taskId),
      qstashConfigured: Boolean(activeQStash),
      qstashRegionUrl: activeQStash?.regionUrl ?? null,
      recentDispatches: getRecentDispatches(),
      lastCronPingAt,
    });
    const frame = `event: sync\ndata: ${data}\n\n`;
    for (const client of Array.from(sseClients)) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function armNextServerTimer(): void {
    if (!enableInternalTimer) return;
    if (nextTimerHandle) {
      clearTimeout(nextTimerHandle);
      nextTimerHandle = null;
    }

    let earliestMs = Number.POSITIVE_INFINITY;
    for (const item of scheduledReminders.values()) {
      if (!item.sent && item.triggerAtMs < earliestMs) {
        earliestMs = item.triggerAtMs;
      }
    }
    if (!Number.isFinite(earliestMs)) return;

    const rawDelay = Math.max(0, earliestMs - nowFn());
    // Cap chunk at 60s so clock jumps or long sleeps still re-check cleanly
    const delayMs = Math.min(rawDelay, 60_000);
    nextTimerHandle = setTimeout(() => {
      nextTimerHandle = null;
      void processDueScheduledReminders().finally(() => {
        armNextServerTimer();
      });
    }, delayMs);
    if (typeof nextTimerHandle.unref === 'function') {
      nextTimerHandle.unref();
    }
  }

  loadPersistedState();

  function pruneDispatchCaches() {
    const cutoff = nowFn() - 24 * 3600_000;
    for (const [id, entry] of dispatchedReminders.entries()) {
      if (Date.parse(entry.sentAt) < cutoff) {
        dispatchedReminders.delete(id);
      }
    }
    while (dispatchedReminders.size > 200) {
      const oldestKey = dispatchedReminders.keys().next().value;
      if (!oldestKey) break;
      dispatchedReminders.delete(oldestKey);
    }
    while (acknowledgedTriggers.size > 500) {
      const oldestKey = acknowledgedTriggers.keys().next().value;
      if (!oldestKey) break;
      acknowledgedTriggers.delete(oldestKey);
    }
  }

  function getRecentDispatches(): DispatchedReminder[] {
    pruneDispatchCaches();
    return Array.from(dispatchedReminders.values());
  }

  /**
   * Resolves active bot token.
   * Because this app is personal/local-first, a token registered directly in the app
   * takes priority over any fallback environment variable, and falls back to env when unset.
   */
  function getActiveBotToken(): {
    token: string | null;
    source: 'env' | 'session' | 'none';
    envInvalidFormat: boolean;
  } {
    if (sessionBotToken && TELEGRAM_TOKEN_REGEX.test(sessionBotToken)) {
      return { token: sessionBotToken, source: 'session', envInvalidFormat: false };
    }
    const rawEnv = stripEnvValue(readEnvBotToken());
    const envToken = normalizeBotToken(rawEnv);
    if (envToken && TELEGRAM_TOKEN_REGEX.test(envToken)) {
      return { token: envToken, source: 'env', envInvalidFormat: false };
    }
    return { token: null, source: 'none', envInvalidFormat: Boolean(rawEnv) };
  }

  function maybeRehydrateSessionToken(rawBodyToken: unknown): void {
    if (typeof rawBodyToken !== 'string') return;
    const normalized = normalizeBotToken(rawBodyToken);
    if (!TELEGRAM_TOKEN_REGEX.test(normalized)) return;
    if (sessionBotToken !== normalized) {
      sessionBotToken = normalized;
      cachedIdentity = null;
      persistState();
    }
  }

  async function callTelegramApi<T>(
    token: string,
    method: 'getMe' | 'getUpdates' | 'sendMessage',
    body?: Record<string, unknown>
  ): Promise<{ ok: boolean; result?: T; description?: string }> {
    if (!TELEGRAM_TOKEN_REGEX.test(token)) {
      return { ok: false, description: 'Formato de token de Telegram inválido.' };
    }

    // Strictly hardcoded Telegram API origin — prevents SSRF
    const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const res = await fetchFn(url, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const rawText = await res.text();
      let data: { ok?: boolean; result?: T; description?: string } | null = null;
      try {
        data = rawText
          ? (JSON.parse(rawText) as { ok?: boolean; result?: T; description?: string })
          : null;
      } catch {
        return {
          ok: false,
          description:
            'Telegram devolvió una respuesta inesperada. Inténtalo de nuevo en unos segundos.',
        };
      }
      return {
        ok: Boolean(data?.ok),
        result: data?.result,
        description: typeof data?.description === 'string' ? data.description : undefined,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        description: isAbort
          ? 'Tiempo de espera agotado al contactar a los servidores de Telegram.'
          : 'No se pudo establecer conexión con api.telegram.org.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveBotIdentity(token: string): Promise<BotIdentity | null> {
    const fingerprint = `${token.slice(0, 6)}:${token.length}`;
    if (cachedIdentity && cachedIdentity.tokenFingerprint === fingerprint) {
      return cachedIdentity.identity;
    }
    const resp = await callTelegramApi<{ username?: string; first_name?: string }>(token, 'getMe');
    if (!resp.ok || !resp.result) {
      return null;
    }
    const identity: BotIdentity = {
      username: resp.result.username ?? null,
      firstName: resp.result.first_name ?? null,
    };
    cachedIdentity = { tokenFingerprint: fingerprint, identity };
    return identity;
  }

  async function runDueReminderPass(): Promise<number> {
    const { token } = getActiveBotToken();
    if (!token) return 0;

    let dispatchedNow = 0;
    let queueChanged = false;
    const now = nowFn();
    for (const [taskId, item] of scheduledReminders.entries()) {
      if (item.sent) continue;
      if (now < item.triggerAtMs) continue;

      // If already handed off to Upstash QStash, let QStash deliver directly to Telegram (zero duplicate pings)
      if (item.qstashMessageId) {
        if (now < item.triggerAtMs + 2_000) continue;
        item.sent = true;
        acknowledgedTriggers.set(taskId, item.triggerAtMs);
        dispatchedReminders.set(taskId, {
          taskId,
          taskTitle: item.taskTitle,
          chatId: item.chatId,
          triggerAtMs: item.triggerAtMs,
          messageId: null,
          sentAt: new Date(nowFn()).toISOString(),
          deliveryStatus: 'enviada',
          detail: 'Alarma programada y entregada desde la nube (QStash)',
        });
        scheduledReminders.delete(taskId);
        pruneDispatchCaches();
        dispatchedNow += 1;
        queueChanged = true;
        continue;
      }

      // Mark sent before network call to prevent duplicate sends across overlapping ticks
      item.sent = true;
      item.attempts += 1;
      const result = await callTelegramApi<{ message_id?: number }>(token, 'sendMessage', {
        chat_id: item.chatId,
        text: item.message,
        disable_web_page_preview: true,
        disable_notification: false,
      });

      if (result.ok) {
        const msgId = result.result?.message_id ?? null;
        acknowledgedTriggers.set(taskId, item.triggerAtMs);
        dispatchedReminders.set(taskId, {
          taskId,
          taskTitle: item.taskTitle,
          chatId: item.chatId,
          triggerAtMs: item.triggerAtMs,
          messageId: msgId,
          sentAt: new Date(nowFn()).toISOString(),
          deliveryStatus: 'enviada',
          detail: msgId ? `Alarma enviada (ID #${msgId})` : 'Alarma enviada automáticamente por Telegram',
        });
        scheduledReminders.delete(taskId);
        pruneDispatchCaches();
        dispatchedNow += 1;
        queueChanged = true;
      } else if (item.attempts < 2) {
        // Retry once after 30 seconds for transient glitches
        item.sent = false;
        item.triggerAtMs = now + 30_000;
        queueChanged = true;
      } else {
        dispatchedReminders.set(taskId, {
          taskId,
          taskTitle: item.taskTitle,
          chatId: item.chatId,
          triggerAtMs: item.triggerAtMs,
          messageId: null,
          sentAt: new Date(nowFn()).toISOString(),
          deliveryStatus: 'error',
          detail: (result.description || 'No se pudo entregar la alarma automática.').slice(0, 220),
        });
        scheduledReminders.delete(taskId);
        pruneDispatchCaches();
        queueChanged = true;
      }
    }
    if (queueChanged) {
      persistState();
      broadcastSseSync();
    }
    armNextServerTimer();
    return dispatchedNow;
  }

  async function processDueScheduledReminders(): Promise<number> {
    if (processingInFlight) {
      return processingInFlight;
    }
    processingInFlight = runDueReminderPass().finally(() => {
      processingInFlight = null;
    });
    return processingInFlight;
  }

  // Arm initial timer for any persisted reminders recovered at boot
  armNextServerTimer();

  function createRateLimiter(maxRequests: number, windowMs: number) {
    return (req: Request, res: Response, next: NextFunction) => {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const key = `${req.path}:${ip}`;
      const now = nowFn();
      const bucket = rateBuckets.get(key);
      if (!bucket || now > bucket.resetAt) {
        rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
        if (rateBuckets.size > 2000) {
          for (const [k, v] of rateBuckets.entries()) {
            if (now > v.resetAt) rateBuckets.delete(k);
          }
        }
        next();
        return;
      }
      if (bucket.count >= maxRequests) {
        res.status(429).json({
          ok: false,
          error: 'Demasiadas solicitudes al bot de Telegram. Espera un momento e inténtalo de nuevo.',
        });
        return;
      }
      bucket.count += 1;
      next();
    };
  }

  function getAllowedRequestHosts(req: Request): Set<string> {
    const allowed = new Set<string>();
    const addHostHeader = (value?: string) => {
      if (!value) return;
      for (const part of value.split(',')) {
        const cleaned = part.trim().toLowerCase();
        if (cleaned) allowed.add(cleaned);
      }
    };
    addHostHeader(req.get('x-forwarded-host'));
    addHostHeader(req.get('host'));

    const envUrls = [
      process.env.APP_URL,
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined,
      process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : undefined,
    ];
    for (const rawUrl of envUrls) {
      const trimmed = rawUrl?.trim();
      if (!trimmed) continue;
      try {
        allowed.add(new URL(trimmed).host.toLowerCase());
      } catch {
        // Ignore malformed env URL
      }
    }
    return allowed;
  }

  function verifyMutationOrigin(req: Request, res: Response, next: NextFunction) {
    // Require custom header on mutating API calls to block cross-site form/CORS CSRF
    if (req.get('x-requested-with') !== 'NocturneGrimoire') {
      res.status(403).json({
        ok: false,
        error: 'Solicitud rechazada: falta la cabecera de verificación de aplicación.',
      });
      return;
    }

    const origin = req.get('origin');
    if (origin && origin !== 'null') {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const allowedHosts = getAllowedRequestHosts(req);
        if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
          res.status(403).json({
            ok: false,
            error: 'Solicitud rechazada: origen no autorizado.',
          });
          return;
        }
      } catch {
        res.status(403).json({
          ok: false,
          error: 'Solicitud rechazada: cabecera Origin inválida.',
        });
        return;
      }
    }
    next();
  }

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const strictTelegramLimiter = createRateLimiter(30, 60_000);
  const scheduleLimiter = createRateLimiter(120, 60_000);

  app.get('/api/telegram/status', async (_req: Request, res: Response) => {
    await processDueScheduledReminders();
    const { token, source, envInvalidFormat } = getActiveBotToken();
    const activeQStash = getActiveQStashConfig();
    const defaultChat = stripEnvValue(readEnvChatId());
    const hasDefaultChatId = TELEGRAM_CHAT_ID_REGEX.test(defaultChat);
    const activeEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
    const cloudScheduledIds = activeEntries
      .filter((r) => Boolean(r.qstashMessageId))
      .map((r) => r.taskId);
    const recentDispatches = getRecentDispatches();

    if (!token) {
      res.json({
        configured: false,
        source: 'none',
        botUsername: null,
        botFirstName: null,
        hasDefaultChatId,
        defaultChatIdMasked: hasDefaultChatId ? maskChatId(defaultChat) : null,
        scheduledCount: activeEntries.length,
        scheduledIds: activeEntries.map((r) => r.taskId),
        cloudScheduledIds,
        qstashConfigured: Boolean(activeQStash),
        qstashRegionUrl: activeQStash?.regionUrl ?? null,
        recentDispatches,
        lastCronPingAt,
        configHint: envInvalidFormat
          ? 'La variable TELEGRAM_BOT_TOKEN tiene formato inválido. Registra tu token directamente abajo.'
          : 'Registra tu token de @BotFather y tu Chat ID abajo para activar las alarmas y temporizadores en Telegram.',
      });
      return;
    }

    const identity = await resolveBotIdentity(token);
    res.json({
      configured: Boolean(identity),
      source,
      botUsername: identity?.username ?? null,
      botFirstName: identity?.firstName ?? null,
      hasDefaultChatId,
      defaultChatIdMasked: hasDefaultChatId ? maskChatId(defaultChat) : null,
      scheduledCount: activeEntries.length,
      scheduledIds: activeEntries.map((r) => r.taskId),
      cloudScheduledIds,
      qstashConfigured: Boolean(activeQStash),
      qstashRegionUrl: activeQStash?.regionUrl ?? null,
      recentDispatches,
      lastCronPingAt,
      configHint: identity
        ? null
        : 'Telegram rechazó el token registrado o no respondió. Verifica el token en @BotFather.',
    });
  });

  app.post(
    '/api/telegram/session-bot',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (req: Request, res: Response) => {
      const rawToken =
        typeof req.body?.botToken === 'string' ? normalizeBotToken(req.body.botToken) : '';
      if (!TELEGRAM_TOKEN_REGEX.test(rawToken)) {
        res.status(400).json({
          ok: false,
          error: 'El token no coincide con el formato de @BotFather (ej. 123456789:ABCdef...).',
        });
        return;
      }

      const check = await callTelegramApi<{ username?: string; first_name?: string }>(
        rawToken,
        'getMe'
      );
      if (!check.ok || !check.result) {
        res.status(400).json({
          ok: false,
          error: check.description || 'Telegram rechazó el token proporcionado.',
        });
        return;
      }

      sessionBotToken = rawToken;
      cachedIdentity = {
        tokenFingerprint: `${rawToken.slice(0, 6)}:${rawToken.length}`,
        identity: {
          username: check.result.username ?? null,
          firstName: check.result.first_name ?? null,
        },
      };
      persistState();
      armNextServerTimer();

      res.json({
        ok: true,
        botUsername: check.result.username ?? null,
        botFirstName: check.result.first_name ?? null,
      });
    }
  );

  app.delete(
    '/api/telegram/session-bot',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (_req: Request, res: Response) => {
      for (const item of scheduledReminders.values()) {
        if (item.qstashMessageId) {
          await cancelQStashMessage(item.qstashMessageId, item.qstashRegionUrl);
        }
      }
      sessionBotToken = null;
      cachedIdentity = null;
      scheduledReminders.clear();
      dispatchedReminders.clear();
      acknowledgedTriggers.clear();
      if (nextTimerHandle) {
        clearTimeout(nextTimerHandle);
        nextTimerHandle = null;
      }
      persistState();
      broadcastSseSync();
      res.json({ ok: true });
    }
  );

  // Connect & validate Upstash QStash token (direct-to-Telegram closed-app delivery)
  app.post(
    '/api/telegram/qstash',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      const rawToken = typeof req.body?.qstashToken === 'string' ? stripEnvValue(req.body.qstashToken) : '';
      const rawUrl = typeof req.body?.qstashUrl === 'string' ? req.body.qstashUrl : '';

      if (!QSTASH_TOKEN_REGEX.test(rawToken)) {
        res.status(400).json({
          ok: false,
          error: 'El token de Upstash QStash no tiene un formato válido. Cópialo desde console.upstash.com.',
        });
        return;
      }

      const normUrl = normalizeQStashOrigin(rawUrl);
      if (normUrl === 'INVALID') {
        res.status(400).json({
          ok: false,
          error:
            'Región de QStash inválida. Selecciona Auto-detectar, US East (qstash-us-east-1.upstash.io) o EU (qstash.upstash.io).',
        });
        return;
      }

      const check = await validateQStashCredentials(rawToken, normUrl);
      if (!check.ok || !check.regionUrl) {
        res.status(400).json({
          ok: false,
          error: check.error || 'Upstash QStash rechazó el token proporcionado.',
        });
        return;
      }

      sessionQStashToken = rawToken;
      sessionQStashUrl = check.regionUrl;

      // Immediately upgrade any eligible armed reminders to QStash cloud delivery
      const { token: botToken } = getActiveBotToken();
      const now = nowFn();
      let upgradedCount = 0;
      if (botToken) {
        for (const item of scheduledReminders.values()) {
          if (item.sent || item.qstashMessageId) continue;
          if (item.triggerAtMs > now + 2_000 && item.triggerAtMs <= now + QSTASH_MAX_DELAY_MS) {
            const pub = await publishToQStash(
              { token: rawToken, regionUrl: check.regionUrl },
              botToken,
              {
                dedupKey: `grimoire-${item.taskId}-${Math.floor(item.triggerAtMs / 1000)}`,
                chatId: item.chatId,
                text: item.message,
                triggerAtMs: item.triggerAtMs,
              }
            );
            if (pub.ok && pub.messageId) {
              item.qstashMessageId = pub.messageId;
              item.qstashRegionUrl = check.regionUrl;
              upgradedCount += 1;
            }
          }
        }
      }

      persistState();
      broadcastSseSync();
      const activeEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
      res.json({
        ok: true,
        regionUrl: check.regionUrl,
        upgradedCount,
        cloudScheduledIds: activeEntries
          .filter((r) => Boolean(r.qstashMessageId))
          .map((r) => r.taskId),
      });
    }
  );

  app.delete(
    '/api/telegram/qstash',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (_req: Request, res: Response) => {
      for (const item of scheduledReminders.values()) {
        if (item.qstashMessageId) {
          await cancelQStashMessage(item.qstashMessageId, item.qstashRegionUrl);
          item.qstashMessageId = null;
          item.qstashRegionUrl = null;
        }
      }
      sessionQStashToken = null;
      sessionQStashUrl = null;
      persistState();
      armNextServerTimer();
      broadcastSseSync();
      res.json({ ok: true });
    }
  );

  // Schedule a 10-second delayed test alarm directly via Upstash QStash -> Telegram API
  app.post(
    '/api/telegram/qstash/test',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      maybeRehydrateQStash(req.body?.qstashToken, req.body?.qstashUrl);

      const { token: botToken } = getActiveBotToken();
      if (!botToken) {
        res.status(400).json({
          ok: false,
          error: 'Primero conecta tu bot de Telegram en la pestaña Token y Chat ID.',
        });
        return;
      }

      const activeQStash = getActiveQStashConfig();
      if (!activeQStash) {
        res.status(400).json({
          ok: false,
          error: 'Primero conecta tu token de Upstash QStash abajo.',
        });
        return;
      }

      const requestedChatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
      const fallbackChatId = stripEnvValue(readEnvChatId());
      const targetChatId = requestedChatId || fallbackChatId;
      if (!TELEGRAM_CHAT_ID_REGEX.test(targetChatId)) {
        res.status(400).json({
          ok: false,
          error: 'Registra primero un Chat ID válido en Token y Chat ID.',
        });
        return;
      }

      const triggerAtMs = nowFn() + 10_000;
      const text = [
        'NOCTURNE GRIMOIRE — PRUEBA EN LA NUBE (QSTASH)',
        '────────────────────────',
        'Esta alarma fue disparada directo desde Upstash QStash sin necesidad de tener la app abierta.',
      ].join('\n');

      const pub = await publishToQStash(activeQStash, botToken, {
        dedupKey: `grimoire-cloud-test-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        chatId: targetChatId,
        text,
        triggerAtMs,
      });

      if (!pub.ok || !pub.messageId) {
        res.status(400).json({
          ok: false,
          error: pub.error || 'Upstash QStash no pudo programar la prueba.',
        });
        return;
      }

      res.json({
        ok: true,
        messageId: pub.messageId,
        triggerAtMs,
        regionUrl: activeQStash.regionUrl,
      });
    }
  );

  app.post(
    '/api/telegram/schedule',
    verifyMutationOrigin,
    scheduleLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      maybeRehydrateQStash(req.body?.qstashToken, req.body?.qstashUrl);

      const items = Array.isArray(req.body?.reminders) ? req.body.reminders : [];
      const fallbackChatId = stripEnvValue(readEnvChatId());
      const now = nowFn();
      // 60 min past grace window avoids flooding ancient overdue tasks while delivering missed alarms cleanly
      const minTriggerMs = now - 60 * 60_000;
      const maxTriggerMs = now + 730 * 24 * 3600_000;

      const activeIds = new Set<string>();
      const { token: botToken } = getActiveBotToken();
      const activeQStash = getActiveQStashConfig();
      let accepted = 0;

      for (const raw of items.slice(0, MAX_REMINDERS_PER_QUEUE)) {
        if (!raw || typeof raw !== 'object') continue;
        const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
        const taskTitle =
          typeof raw.taskTitle === 'string' && raw.taskTitle.trim()
            ? raw.taskTitle.trim().slice(0, 120)
            : 'Alarma programada';
        const rawChat = typeof raw.chatId === 'string' ? raw.chatId.trim() : '';
        const chatId = rawChat || fallbackChatId;
        const message = typeof raw.message === 'string' ? raw.message.trim() : '';
        const triggerAtMs = typeof raw.triggerAtMs === 'number' ? raw.triggerAtMs : NaN;

        if (
          !TASK_ID_REGEX.test(taskId) ||
          !TELEGRAM_CHAT_ID_REGEX.test(chatId) ||
          !message ||
          message.length > 2000 ||
          !Number.isFinite(triggerAtMs) ||
          triggerAtMs < minTriggerMs ||
          triggerAtMs > maxTriggerMs
        ) {
          continue;
        }

        // Never locally re-send a past-due alarm when QStash is active or the client flagged it as cloud-scheduled.
        // Reconcile it cleanly via dispatchedReminders so the client marks it notified without duplicating the Telegram message.
        if (
          (raw.alreadyCloudScheduled === true && triggerAtMs <= now + 2_000) ||
          (activeQStash && triggerAtMs <= now - 2_000)
        ) {
          if (acknowledgedTriggers.get(taskId) !== triggerAtMs) {
            acknowledgedTriggers.set(taskId, triggerAtMs);
            dispatchedReminders.set(taskId, {
              taskId,
              taskTitle,
              chatId,
              triggerAtMs,
              messageId: null,
              sentAt: new Date(now).toISOString(),
              deliveryStatus: 'enviada',
              detail: 'Alarma entregada previamente desde la nube (QStash)',
            });
          }
          continue;
        }

        const priorDispatch = dispatchedReminders.get(taskId);
        if (
          priorDispatch &&
          priorDispatch.deliveryStatus === 'enviada' &&
          priorDispatch.triggerAtMs === triggerAtMs
        ) {
          continue;
        }
        if (acknowledgedTriggers.get(taskId) === triggerAtMs) {
          continue;
        }
        if (priorDispatch && priorDispatch.triggerAtMs !== triggerAtMs) {
          dispatchedReminders.delete(taskId);
        }
        if (acknowledgedTriggers.has(taskId) && acknowledgedTriggers.get(taskId) !== triggerAtMs) {
          acknowledgedTriggers.delete(taskId);
        }

        activeIds.add(taskId);
        const existing = scheduledReminders.get(taskId);
        // Preserve an already-published QStash alarm when trigger time & chat match (prevents re-sending if message wording shifts across dueAt)
        if (
          existing &&
          existing.qstashMessageId &&
          existing.chatId === chatId &&
          existing.triggerAtMs === triggerAtMs
        ) {
          accepted++;
          continue;
        }
        if (
          existing &&
          existing.chatId === chatId &&
          existing.triggerAtMs === triggerAtMs &&
          existing.message === message
        ) {
          // If QStash became active after this alarm was initially queued locally, upgrade it now
          if (
            !existing.qstashMessageId &&
            activeQStash &&
            botToken &&
            triggerAtMs > now + 2_000 &&
            triggerAtMs <= now + QSTASH_MAX_DELAY_MS
          ) {
            const pub = await publishToQStash(activeQStash, botToken, {
              dedupKey: `grimoire-${taskId}-${Math.floor(triggerAtMs / 1000)}`,
              chatId,
              text: message,
              triggerAtMs,
            });
            if (pub.ok && pub.messageId) {
              existing.qstashMessageId = pub.messageId;
              existing.qstashRegionUrl = activeQStash.regionUrl;
            }
          }
          accepted++;
          continue;
        }

        // Cancel previous cloud alarm before replacing with updated time/message
        if (existing?.qstashMessageId) {
          await cancelQStashMessage(existing.qstashMessageId, existing.qstashRegionUrl);
        }

        let qstashMessageId: string | null = null;
        let qstashRegionUrl: string | null = null;
        if (
          activeQStash &&
          botToken &&
          triggerAtMs > now + 2_000 &&
          triggerAtMs <= now + QSTASH_MAX_DELAY_MS
        ) {
          const pub = await publishToQStash(activeQStash, botToken, {
            dedupKey: `grimoire-${taskId}-${Math.floor(triggerAtMs / 1000)}`,
            chatId,
            text: message,
            triggerAtMs,
          });
          if (pub.ok && pub.messageId) {
            qstashMessageId = pub.messageId;
            qstashRegionUrl = activeQStash.regionUrl;
          }
        }

        scheduledReminders.set(taskId, {
          taskId,
          taskTitle,
          chatId,
          triggerAtMs,
          message,
          sent: false,
          attempts: 0,
          qstashMessageId,
          qstashRegionUrl,
        });
        accepted++;
      }

      for (const existingId of Array.from(scheduledReminders.keys())) {
        if (!activeIds.has(existingId)) {
          const removed = scheduledReminders.get(existingId);
          if (removed?.qstashMessageId) {
            await cancelQStashMessage(removed.qstashMessageId, removed.qstashRegionUrl);
          }
          scheduledReminders.delete(existingId);
        }
      }

      persistState();
      await processDueScheduledReminders();
      armNextServerTimer();
      const remainingEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
      res.json({
        ok: true,
        scheduledCount: remainingEntries.length,
        acceptedCount: accepted,
        scheduledIds: remainingEntries.map((r) => r.taskId),
        cloudScheduledIds: remainingEntries
          .filter((r) => Boolean(r.qstashMessageId))
          .map((r) => r.taskId),
        qstashConfigured: Boolean(activeQStash),
        qstashRegionUrl: activeQStash?.regionUrl ?? null,
        recentDispatches: getRecentDispatches(),
      });
    }
  );

  app.post(
    '/api/telegram/tick',
    verifyMutationOrigin,
    scheduleLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      maybeRehydrateQStash(req.body?.qstashToken, req.body?.qstashUrl);
      const dispatchedNow = await processDueScheduledReminders();
      const remainingEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
      res.json({
        ok: true,
        dispatchedNow,
        scheduledCount: remainingEntries.length,
        scheduledIds: remainingEntries.map((r) => r.taskId),
        cloudScheduledIds: remainingEntries
          .filter((r) => Boolean(r.qstashMessageId))
          .map((r) => r.taskId),
        recentDispatches: getRecentDispatches(),
      });
    }
  );

  app.post(
    '/api/telegram/dispatches/ack',
    verifyMutationOrigin,
    scheduleLimiter,
    (req: Request, res: Response) => {
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      for (const raw of items.slice(0, 100)) {
        if (!raw || typeof raw !== 'object') continue;
        const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
        const triggerAtMs = typeof raw.triggerAtMs === 'number' ? raw.triggerAtMs : NaN;
        if (!TASK_ID_REGEX.test(taskId)) continue;
        if (Number.isFinite(triggerAtMs)) {
          acknowledgedTriggers.set(taskId, triggerAtMs);
        }
        dispatchedReminders.delete(taskId);
      }
      pruneDispatchCaches();
      persistState();
      res.json({ ok: true });
    }
  );

  app.delete(
    '/api/telegram/schedule/:taskId',
    verifyMutationOrigin,
    scheduleLimiter,
    async (req: Request, res: Response) => {
      const taskId = String(req.params.taskId || '').trim();
      if (TASK_ID_REGEX.test(taskId)) {
        const existing = scheduledReminders.get(taskId);
        if (existing?.qstashMessageId) {
          await cancelQStashMessage(existing.qstashMessageId, existing.qstashRegionUrl);
        }
        scheduledReminders.delete(taskId);
        persistState();
        armNextServerTimer();
      }
      res.json({ ok: true });
    }
  );

  // Live SSE keep-alive & push stream: keeps Cloud Run CPU active while alarms are armed in an open/background tab
  app.get('/api/telegram/stream', (req: Request, res: Response) => {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      res.status(429).json({ ok: false, error: 'Demasiadas conexiones activas.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    sseClients.add(res);
    const sendSnapshot = () => {
      const activeEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
      const activeQStash = getActiveQStashConfig();
      res.write(
        `event: sync\ndata: ${JSON.stringify({
          scheduledCount: activeEntries.length,
          scheduledIds: activeEntries.map((r) => r.taskId),
          cloudScheduledIds: activeEntries
            .filter((r) => Boolean(r.qstashMessageId))
            .map((r) => r.taskId),
          qstashConfigured: Boolean(activeQStash),
          qstashRegionUrl: activeQStash?.regionUrl ?? null,
          recentDispatches: getRecentDispatches(),
          lastCronPingAt,
        })}\n\n`
      );
    };

    sendSnapshot();
    void processDueScheduledReminders();

    const heartbeatTimer = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, 15_000);

    const tickTimer = setInterval(() => {
      void processDueScheduledReminders();
    }, 1_000);

    const maxAgeTimer = setTimeout(() => {
      cleanup();
      try {
        res.end();
      } catch {
        // Ignore already-closed socket
      }
    }, SSE_MAX_LIFETIME_MS);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeatTimer);
      clearInterval(tickTimer);
      clearTimeout(maxAgeTimer);
      sseClients.delete(res);
    };

    req.on('close', cleanup);
    req.on('error', cleanup);
  });

  // Same-origin endpoint to retrieve the personal Cron wake-up URL for closed-app notifications
  app.post(
    '/api/telegram/cron-config',
    verifyMutationOrigin,
    scheduleLimiter,
    (_req: Request, res: Response) => {
      res.json({
        ok: true,
        cronKey: cronSecret,
        cronPath: `/api/telegram/cron?key=${encodeURIComponent(cronSecret)}`,
        lastCronPingAt,
      });
    }
  );

  // External Cron wake-up endpoint (e.g. cron-job.org every 1 min) so Cloud Run wakes and delivers due Telegram alarms even when the app is completely closed
  const handleCronWake = async (req: Request, res: Response) => {
    const queryKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    const authHeader = req.get('authorization') || '';
    const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedKey = queryKey || bearerKey;

    if (!providedKey || !cronSecret || !timingSafeEquals(providedKey, cronSecret)) {
      res.status(401).json({
        ok: false,
        error: 'Clave de cron inválida o ausente.',
      });
      return;
    }

    lastCronPingAt = new Date(nowFn()).toISOString();
    const dispatchedNow = await processDueScheduledReminders();
    persistState();
    const remainingEntries = Array.from(scheduledReminders.values()).filter((r) => !r.sent);
    const { token } = getActiveBotToken();

    res.json({
      ok: true,
      dispatchedNow,
      scheduledCount: remainingEntries.length,
      botConfigured: Boolean(token),
      checkedAt: lastCronPingAt,
    });
  };

  app.get('/api/telegram/cron', strictTelegramLimiter, handleCronWake);
  app.post('/api/telegram/cron', strictTelegramLimiter, handleCronWake);

  app.post(
    '/api/telegram/detect-chat',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      const { token } = getActiveBotToken();
      if (!token) {
        res.status(400).json({
          ok: false,
          error: 'Primero ingresa y conecta tu token de bot de Telegram.',
        });
        return;
      }

      type TgUpdate = {
        message?: {
          chat?: {
            id?: number;
            type?: string;
            title?: string;
            username?: string;
            first_name?: string;
          };
        };
        channel_post?: {
          chat?: {
            id?: number;
            type?: string;
            title?: string;
            username?: string;
            first_name?: string;
          };
        };
      };

      const resp = await callTelegramApi<TgUpdate[]>(token, 'getUpdates', { limit: 15 });
      if (!resp.ok || !Array.isArray(resp.result)) {
        res.status(400).json({
          ok: false,
          error: resp.description || 'No fue posible consultar mensajes recientes del bot.',
        });
        return;
      }

      const seen = new Map<string, { chatId: string; label: string; type: string }>();
      for (const upd of resp.result) {
        const chat = upd.message?.chat ?? upd.channel_post?.chat;
        if (!chat || typeof chat.id !== 'number') continue;
        const idStr = String(chat.id);
        if (!TELEGRAM_CHAT_ID_REGEX.test(idStr)) continue;
        const label =
          chat.title ||
          (chat.username ? `@${chat.username}` : '') ||
          chat.first_name ||
          `Chat ${idStr}`;
        seen.set(idStr, {
          chatId: idStr,
          label: label.slice(0, 80),
          type: typeof chat.type === 'string' ? chat.type : 'private',
        });
      }

      res.json({
        ok: true,
        chats: Array.from(seen.values()),
      });
    }
  );

  app.post(
    '/api/telegram/send',
    verifyMutationOrigin,
    strictTelegramLimiter,
    async (req: Request, res: Response) => {
      maybeRehydrateSessionToken(req.body?.botToken);
      const { token } = getActiveBotToken();
      if (!token) {
        res.status(400).json({
          ok: false,
          error: 'Bot de Telegram no configurado. Registra tu token en la pestaña Telegram.',
        });
        return;
      }

      const requestedChatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
      const fallbackChatId = stripEnvValue(readEnvChatId());
      const targetChatId = requestedChatId || fallbackChatId;

      if (!TELEGRAM_CHAT_ID_REGEX.test(targetChatId)) {
        res.status(400).json({
          ok: false,
          error: 'Chat ID inválido. Ingresa un Chat ID numérico válido de Telegram.',
        });
        return;
      }

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!rawText || rawText.length > 2000) {
        res.status(400).json({
          ok: false,
          error: 'El mensaje debe contener entre 1 y 2000 caracteres.',
        });
        return;
      }

      const sent = await callTelegramApi<{ message_id?: number; date?: number }>(
        token,
        'sendMessage',
        {
          chat_id: targetChatId,
          text: rawText,
          disable_web_page_preview: true,
          disable_notification: false,
        }
      );

      if (!sent.ok) {
        res.status(400).json({
          ok: false,
          error: sent.description || 'Telegram no pudo entregar el mensaje.',
        });
        return;
      }

      res.json({
        ok: true,
        messageId: sent.result?.message_id ?? null,
        sentAt: new Date(nowFn()).toISOString(),
      });
    }
  );

  // Ensure /api/* routes ALWAYS return JSON (never fall through to HTML)
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      error: 'Ruta de API no encontrada.',
    });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message =
      status === 413
        ? 'El cuerpo de la solicitud supera el límite permitido.'
        : status === 400
          ? 'Solicitud JSON inválida enviada al servidor.'
          : 'Error interno en el servidor de Telegram.';
    res.status(status).json({ ok: false, error: message });
  });

  return {
    app,
    processDueScheduledReminders,
    getScheduledCount: () =>
      Array.from(scheduledReminders.values()).filter((r) => !r.sent).length,
    getCronSecret: () => cronSecret,
    dispose: () => {
      if (nextTimerHandle) {
        clearTimeout(nextTimerHandle);
        nextTimerHandle = null;
      }
      for (const client of Array.from(sseClients)) {
        try {
          client.end();
        } catch {
          // Ignore close errors
        }
      }
      sseClients.clear();
    },
  };
}

const defaultBundle = createTelegramAppBundle();

export function createTelegramApp(): Express {
  return defaultBundle.app;
}

export async function processDueScheduledReminders(): Promise<number> {
  return defaultBundle.processDueScheduledReminders();
}

export default defaultBundle.app;
