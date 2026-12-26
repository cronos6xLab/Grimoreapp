import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlarmClock,
  Bell,
  Check,
  Image as ImageIcon,
  Link2,
  Plus,
  Search,
  Send,
  Timer,
} from 'lucide-react';
import {
  BloodDripDivider,
  CathedralBackdrop,
  CategorySigilIcon,
  CrescentBrandMark,
  GothicCornerFiligree,
} from './components/GothicArt';
import { ParchmentDossier } from './components/ParchmentDossier';
import { TaskModal } from './components/TaskModal';
import { CategoriesView } from './components/CategoriesView';
import { TelegramView, type ArmedAlarmViewItem } from './components/TelegramView';
import { CalendarView } from './components/CalendarView';
import { ProfileView } from './components/ProfileView';
import { useGrimoireStore } from './hooks/useGrimoireStore';
import type {
  ActiveTab,
  TaskItem,
  TaskPriority,
  TelegramDispatchEvent,
  TelegramServerStatus,
} from './types/grimoire';
import {
  buildCastleMapNodes,
  computeHudStats,
  computeTaskReminderTriggerMs,
  filterAndSortTasks,
  formatLiveCountdown,
  formatRelativeCountdown,
  formatTelegramQuickTimer,
  formatTelegramTaskReminder,
  isTaskOverdue,
  PRIORITY_LABELS,
  shouldAutoScheduleTaskReminder,
} from './utils/grimoireLogic';
import { playGothicAlarmChime } from './utils/alarmAudio';
import { createBackgroundTicker } from './utils/backgroundTicker';
import { telegramApiFetch } from './utils/telegramApi';

const EMPTY_TELEGRAM_STATUS: TelegramServerStatus = {
  configured: false,
  source: 'none',
  botUsername: null,
  botFirstName: null,
  hasDefaultChatId: false,
  defaultChatIdMasked: null,
  scheduledCount: 0,
  scheduledIds: [],
  cloudScheduledIds: [],
  qstashConfigured: false,
  qstashRegionUrl: null,
};

export default function App() {
  const store = useGrimoireStore();
  const [activeTab, setActiveTab] = useState<ActiveTab>('tareas');
  const [statusFilter, setStatusFilter] = useState<'todas' | 'pendientes' | 'proximas' | 'completadas'>('todas');
  const [categoryFilter, setCategoryFilter] = useState<string>('todas');
  const [priorityFilter, setPriorityFilter] = useState<'todas' | TaskPriority>('todas');
  const [searchQuery, setSearchQuery] = useState('');

  // On-demand detail view: null by default, opens ONLY when user selects a task
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [isTaskModalOpen, setIsTaskModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [initialDateKey, setInitialDateKey] = useState<string | null>(null);

  const {
    markTaskNotified,
    markAlarmsCloudScheduled,
    clearCloudScheduledFlags,
    markQuickTimerFired,
    recordNotificationLog,
    toggleTaskComplete,
    deleteTask,
  } = store;

  const [telegramStatus, setTelegramStatus] = useState<TelegramServerStatus>(EMPTY_TELEGRAM_STATUS);
  const [telegramStatusError, setTelegramStatusError] = useState<string | null>(null);
  const [liveStreamConnected, setLiveStreamConnected] = useState(false);
  const [sendingTelegramTaskId, setSendingTelegramTaskId] = useState<string | null>(null);
  const [bannerFeedback, setBannerFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());

  const reconciledDispatchesRef = useRef<Set<string>>(new Set());
  const lastSchedulePayloadRef = useRef<string>('');
  const lastTickTriggeredAtRef = useRef<number>(0);
  const autoRehydratedTokenRef = useRef<string>('');
  const autoRehydratedQStashRef = useRef<string>('');

  const tasksRef = useRef(store.tasks);
  tasksRef.current = store.tasks;
  const quickTimersRef = useRef(store.quickTimers);
  quickTimersRef.current = store.quickTimers;
  const soundEnabledRef = useRef(store.profile.soundAlertsEnabled);
  soundEnabledRef.current = store.profile.soundAlertsEnabled;
  const savedBotTokenRef = useRef(store.profile.telegramBotToken);
  savedBotTokenRef.current = store.profile.telegramBotToken;
  const savedQStashTokenRef = useRef(store.profile.qstashToken);
  savedQStashTokenRef.current = store.profile.qstashToken;
  const savedQStashUrlRef = useRef(store.profile.qstashUrl);
  savedQStashUrlRef.current = store.profile.qstashUrl;
  const reminderMinutesRef = useRef(store.profile.reminderMinutesBefore);
  reminderMinutesRef.current = store.profile.reminderMinutesBefore;
  const reconciledCloudKeysRef = useRef<Set<string>>(new Set());

  const persistCloudScheduledIds = useCallback(
    (ids?: string[]) => {
      if (!ids || ids.length === 0) return;
      const entries: Array<{ id: string; triggerAtMs: number }> = [];
      for (const id of ids) {
        const timer = quickTimersRef.current.find((qt) => qt.id === id && !qt.fired);
        if (timer) {
          entries.push({ id: timer.id, triggerAtMs: timer.triggerAtMs });
          continue;
        }
        const task = tasksRef.current.find((t) => t.id === id && !t.notified);
        if (task) {
          const triggerMs = computeTaskReminderTriggerMs(task, reminderMinutesRef.current);
          if (triggerMs !== null) {
            entries.push({ id: task.id, triggerAtMs: triggerMs });
          }
        }
      }
      if (entries.length > 0) {
        markAlarmsCloudScheduled(entries);
      }
    },
    [markAlarmsCloudScheduled]
  );

  const reconcileServerDispatches = useCallback(
    async (dispatches?: TelegramDispatchEvent[]) => {
      if (!dispatches || dispatches.length === 0) return;

      const toAck: Array<{ taskId: string; triggerAtMs: number }> = [];
      let alertedTitle: string | null = null;

      for (const item of dispatches) {
        const key = `${item.taskId}:${item.sentAt}`;
        if (reconciledDispatchesRef.current.has(key)) continue;
        reconciledDispatchesRef.current.add(key);

        try {
          if (item.deliveryStatus === 'enviada') {
            const matchedTask = tasksRef.current.find((t) => t.id === item.taskId);
            if (matchedTask && !matchedTask.notified) {
              await markTaskNotified(matchedTask);
            }
            const matchedTimer = quickTimersRef.current.find((qt) => qt.id === item.taskId);
            if (matchedTimer && !matchedTimer.fired) {
              markQuickTimerFired(matchedTimer.id);
            }
            // Only chime/banner if the alarm fired right now (not a historical cloud alarm reconciled on reopen)
            if (Math.abs(Date.now() - item.triggerAtMs) <= 20_000) {
              alertedTitle = item.taskTitle;
            }
          }
          await recordNotificationLog({
            taskId: item.taskId,
            taskTitle: item.taskTitle,
            chatId: item.chatId || '00000',
            deliveryStatus: item.deliveryStatus,
            detail: item.detail,
          });
          toAck.push({ taskId: item.taskId, triggerAtMs: item.triggerAtMs });
        } catch {
          reconciledDispatchesRef.current.delete(key);
        }
      }

      if (alertedTitle) {
        if (soundEnabledRef.current) {
          playGothicAlarmChime();
        }
        setBannerFeedback({
          type: 'ok',
          text: `Alarma enviada por Telegram: "${alertedTitle}".`,
        });
      }

      if (toAck.length > 0) {
        void telegramApiFetch<{ ok?: boolean; error?: string }>('/api/telegram/dispatches/ack', {
          method: 'POST',
          body: { items: toAck },
        });
      }
    },
    [markTaskNotified, markQuickTimerFired, recordNotificationLog]
  );

  const refreshTelegramStatus = useCallback(async () => {
    const result = await telegramApiFetch<TelegramServerStatus & { error?: string }>(
      '/api/telegram/status'
    );
    if (!result.ok || !result.data) {
      setTelegramStatus(EMPTY_TELEGRAM_STATUS);
      setTelegramStatusError(
        result.error || 'No se pudo consultar el estado del bot en el servidor.'
      );
      return;
    }

    // Automatically re-hydrate locally saved bot & QStash tokens into server RAM if server restarted
    const localToken = savedBotTokenRef.current.trim();
    const localQStash = savedQStashTokenRef.current.trim();
    const localQStashUrl = savedQStashUrlRef.current.trim();
    let rehydratedAny = false;

    if (!result.data.configured && localToken && autoRehydratedTokenRef.current !== localToken) {
      autoRehydratedTokenRef.current = localToken;
      const relink = await telegramApiFetch<{ ok?: boolean }>('/api/telegram/session-bot', {
        method: 'POST',
        body: { botToken: localToken },
      });
      if (relink.ok && relink.data?.ok) {
        rehydratedAny = true;
      }
    }

    if (
      !result.data.qstashConfigured &&
      localQStash &&
      autoRehydratedQStashRef.current !== `${localQStash}|${localQStashUrl}`
    ) {
      autoRehydratedQStashRef.current = `${localQStash}|${localQStashUrl}`;
      const relinkQ = await telegramApiFetch<{ ok?: boolean }>('/api/telegram/qstash', {
        method: 'POST',
        body: {
          qstashToken: localQStash,
          qstashUrl: localQStashUrl || 'auto',
          ...(localToken ? { botToken: localToken } : {}),
        },
      });
      if (relinkQ.ok && relinkQ.data?.ok) {
        rehydratedAny = true;
      }
    }

    if (rehydratedAny) {
      const refreshed = await telegramApiFetch<TelegramServerStatus & { error?: string }>(
        '/api/telegram/status'
      );
      if (refreshed.ok && refreshed.data) {
        setTelegramStatusError(null);
        setTelegramStatus(refreshed.data);
        persistCloudScheduledIds(refreshed.data.cloudScheduledIds);
        if (refreshed.data.recentDispatches && refreshed.data.recentDispatches.length > 0) {
          void reconcileServerDispatches(refreshed.data.recentDispatches);
        }
        return;
      }
    }

    setTelegramStatusError(null);
    setTelegramStatus(result.data);
    persistCloudScheduledIds(result.data.cloudScheduledIds);
    if (result.data.recentDispatches && result.data.recentDispatches.length > 0) {
      void reconcileServerDispatches(result.data.recentDispatches);
    }
  }, [reconcileServerDispatches, persistCloudScheduledIds]);

  useEffect(() => {
    void refreshTelegramStatus();
  }, [refreshTelegramStatus]);

  useEffect(() => {
    if (!bannerFeedback) return;
    const t = setTimeout(() => setBannerFeedback(null), 6500);
    return () => clearTimeout(t);
  }, [bannerFeedback]);

  const categoryMap = useMemo(
    () => new Map(store.categories.map((c) => [c.id, c])),
    [store.categories]
  );

  const hudStats = useMemo(
    () => computeHudStats(store.tasks, 0, telegramStatus.configured),
    [store.tasks, telegramStatus.configured]
  );

  const castleRooms = useMemo(
    () => buildCastleMapNodes(store.categories, store.tasks),
    [store.categories, store.tasks]
  );

  const visibleTasks = useMemo(
    () =>
      filterAndSortTasks(store.tasks, {
        statusFilter,
        categoryId: categoryFilter,
        searchQuery,
        priorityFilter,
      }),
    [store.tasks, statusFilter, categoryFilter, searchQuery, priorityFilter]
  );

  const selectedTask = useMemo(() => {
    if (!selectedTaskId) return null;
    return store.tasks.find((t) => t.id === selectedTaskId) ?? null;
  }, [selectedTaskId, store.tasks]);

  // Unified list of all armed task alarms + active quick countdown timers
  const serverScheduledSet = useMemo(
    () => new Set(telegramStatus.scheduledIds ?? []),
    [telegramStatus.scheduledIds]
  );
  const cloudScheduledSet = useMemo(
    () => new Set(telegramStatus.cloudScheduledIds ?? []),
    [telegramStatus.cloudScheduledIds]
  );

  const qstashActive =
    Boolean(telegramStatus.qstashConfigured) || Boolean(store.profile.qstashToken.trim());

  const armedAlarms = useMemo<ArmedAlarmViewItem[]>(() => {
    const items: ArmedAlarmViewItem[] = [];
    const now = Date.now();

    for (const timer of store.quickTimers) {
      if (timer.fired) continue;
      const alreadyCloud =
        cloudScheduledSet.has(timer.id) || timer.cloudScheduledTriggerMs === timer.triggerAtMs;
      // Already handed off to QStash (or QStash active and trigger passed while app was closed) -> never re-arm or duplicate
      if (
        (timer.cloudScheduledTriggerMs === timer.triggerAtMs && now >= timer.triggerAtMs) ||
        (qstashActive && now >= timer.triggerAtMs + 2_000)
      ) {
        continue;
      }
      items.push({
        id: timer.id,
        kind: 'timer',
        title: timer.label,
        triggerAtMs: timer.triggerAtMs,
        syncedOnServer: serverScheduledSet.has(timer.id) || alreadyCloud,
        syncedOnCloud: alreadyCloud,
        timer,
      });
    }

    for (const task of store.tasks) {
      if (!shouldAutoScheduleTaskReminder(task, store.profile.reminderMinutesBefore, now)) {
        continue;
      }
      const triggerAtMs = computeTaskReminderTriggerMs(task, store.profile.reminderMinutesBefore);
      if (triggerAtMs === null) continue;
      const alreadyCloud =
        cloudScheduledSet.has(task.id) || task.cloudScheduledTriggerMs === triggerAtMs;
      // Already handed off to QStash (or QStash active and trigger passed while app was closed) -> reconcile locally without re-sending
      if (
        (task.cloudScheduledTriggerMs === triggerAtMs && now >= triggerAtMs) ||
        (qstashActive && now >= triggerAtMs + 2_000)
      ) {
        continue;
      }
      items.push({
        id: task.id,
        kind: 'task',
        title: task.title,
        triggerAtMs,
        syncedOnServer: serverScheduledSet.has(task.id) || alreadyCloud,
        syncedOnCloud: alreadyCloud,
        task,
      });
    }

    return items.sort((a, b) => a.triggerAtMs - b.triggerAtMs);
  }, [
    store.quickTimers,
    store.tasks,
    store.profile.reminderMinutesBefore,
    serverScheduledSet,
    cloudScheduledSet,
    qstashActive,
  ]);

  // Reconcile alarms already delivered by Upstash QStash while the app was closed (prevents duplicate sends on reopen)
  useEffect(() => {
    const now = clockNowMs;
    const chatId = store.profile.telegramChatId.trim() || '00000';

    for (const task of store.tasks) {
      if (task.status !== 'pendiente' || task.notified || !task.reminderEnabled) continue;
      const triggerAtMs = computeTaskReminderTriggerMs(task, store.profile.reminderMinutesBefore);
      if (triggerAtMs === null) continue;
      const firedInCloud =
        (task.cloudScheduledTriggerMs === triggerAtMs && now >= triggerAtMs) ||
        (qstashActive && now >= triggerAtMs + 2_000 && now - triggerAtMs <= 24 * 3600_000);
      if (firedInCloud) {
        const key = `cloud:${task.id}:${triggerAtMs}`;
        if (reconciledCloudKeysRef.current.has(key)) continue;
        reconciledCloudKeysRef.current.add(key);
        void markTaskNotified(task);
        void recordNotificationLog({
          taskId: task.id,
          taskTitle: task.title,
          chatId,
          deliveryStatus: 'enviada',
          detail: 'Entregada automáticamente desde la nube (QStash)',
        });
      }
    }

    for (const timer of store.quickTimers) {
      if (timer.fired) continue;
      const firedInCloud =
        (timer.cloudScheduledTriggerMs === timer.triggerAtMs && now >= timer.triggerAtMs) ||
        (qstashActive && now >= timer.triggerAtMs + 2_000);
      if (firedInCloud) {
        const key = `cloud:${timer.id}:${timer.triggerAtMs}`;
        if (reconciledCloudKeysRef.current.has(key)) continue;
        reconciledCloudKeysRef.current.add(key);
        markQuickTimerFired(timer.id);
        void recordNotificationLog({
          taskId: timer.id,
          taskTitle: timer.label,
          chatId,
          deliveryStatus: 'enviada',
          detail: 'Temporizador entregado desde la nube (QStash)',
        });
      }
    }
  }, [
    clockNowMs,
    qstashActive,
    store.tasks,
    store.quickTimers,
    store.profile.reminderMinutesBefore,
    store.profile.telegramChatId,
    markTaskNotified,
    markQuickTimerFired,
    recordNotificationLog,
  ]);

  const sendTelegramText = useCallback(
    async (
      chatId: string,
      text: string,
      meta: { taskId: string; taskTitle: string },
      botTokenOverride?: string
    ): Promise<void> => {
      const effectiveChatId = chatId.trim();
      const effectiveToken = (botTokenOverride ?? savedBotTokenRef.current).trim();
      const result = await telegramApiFetch<{
        ok?: boolean;
        messageId?: number;
        error?: string;
      }>('/api/telegram/send', {
        method: 'POST',
        body: {
          chatId: effectiveChatId,
          text,
          ...(effectiveToken ? { botToken: effectiveToken } : {}),
        },
      });
      if (!result.ok || !result.data?.ok) {
        const errMsg =
          result.error ||
          result.data?.error ||
          'No se pudo entregar el mensaje por Telegram.';
        await recordNotificationLog({
          taskId: meta.taskId,
          taskTitle: meta.taskTitle,
          chatId: effectiveChatId || '00000',
          deliveryStatus: 'error',
          detail: errMsg,
        });
        throw new Error(errMsg);
      }

      await recordNotificationLog({
        taskId: meta.taskId,
        taskTitle: meta.taskTitle,
        chatId: effectiveChatId || '00000',
        deliveryStatus: 'enviada',
        detail: result.data.messageId
          ? `Entregado (ID #${result.data.messageId})`
          : 'Entregado por Telegram',
      });
    },
    [recordNotificationLog]
  );

  const handleSendTaskTelegram = useCallback(
    async (task: TaskItem) => {
      const targetChat = store.profile.telegramChatId.trim();
      const hasToken = telegramStatus.configured || Boolean(store.profile.telegramBotToken.trim());
      if (!hasToken) {
        setBannerFeedback({
          type: 'err',
          text: 'Registra primero el token de tu bot en la pestaña Telegram para enviar recordatorios.',
        });
        setSelectedTaskId(null);
        setActiveTab('telegram');
        return;
      }
      if (!targetChat && !telegramStatus.hasDefaultChatId) {
        setBannerFeedback({
          type: 'err',
          text: 'Registra tu Chat ID en la pestaña Telegram para recibir alertas.',
        });
        setSelectedTaskId(null);
        setActiveTab('telegram');
        return;
      }

      setSendingTelegramTaskId(task.id);
      try {
        const catName = categoryMap.get(task.categoryId)?.name || 'General';
        const message = formatTelegramTaskReminder(task, catName);
        await sendTelegramText(targetChat, message, {
          taskId: task.id,
          taskTitle: task.title,
        });
        await markTaskNotified(task);
        setBannerFeedback({
          type: 'ok',
          text: `Recordatorio enviado por Telegram: "${task.title}".`,
        });
      } catch (err) {
        setBannerFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'Error al enviar el recordatorio.',
        });
      } finally {
        setSendingTelegramTaskId(null);
      }
    },
    [
      telegramStatus.configured,
      telegramStatus.hasDefaultChatId,
      store.profile.telegramBotToken,
      store.profile.telegramChatId,
      categoryMap,
      sendTelegramText,
      markTaskNotified,
    ]
  );

  // Sync armed task alarms & quick timers to the authoritative server scheduler
  useEffect(() => {
    const hasToken = telegramStatus.configured || Boolean(store.profile.telegramBotToken.trim());
    const targetChat = store.profile.telegramChatId.trim();
    const canDeliver = hasToken && (Boolean(targetChat) || telegramStatus.hasDefaultChatId);

    // If notifications are disabled or credentials cleared, explicitly clear server schedule!
    const reminders =
      !store.profile.autoNotifyEnabled || !canDeliver
        ? []
        : armedAlarms.map((item) => {
            if (item.kind === 'timer' && item.timer) {
              return {
                taskId: item.timer.id,
                taskTitle: item.timer.label,
                chatId: targetChat,
                triggerAtMs: item.timer.triggerAtMs,
                message: formatTelegramQuickTimer(item.timer),
                alreadyCloudScheduled: Boolean(item.syncedOnCloud),
              };
            }
            const t = item.task!;
            const catName = categoryMap.get(t.categoryId)?.name || 'General';
            return {
              taskId: t.id,
              taskTitle: t.title,
              chatId: targetChat,
              triggerAtMs: item.triggerAtMs,
              // Pass triggerAtMs - 1000 so scheduled message text stays deterministic across dueAt
              message: formatTelegramTaskReminder(t, catName, item.triggerAtMs - 1000),
              alreadyCloudScheduled: Boolean(item.syncedOnCloud),
            };
          });

    const payloadJson = JSON.stringify({
      reminders,
      enabled: store.profile.autoNotifyEnabled,
      qstashConfigured: Boolean(telegramStatus.qstashConfigured),
    });
    if (lastSchedulePayloadRef.current === payloadJson) return;
    lastSchedulePayloadRef.current = payloadJson;

    const effectiveToken = store.profile.telegramBotToken.trim();
    const effectiveQStashToken = store.profile.qstashToken.trim();
    const effectiveQStashUrl = store.profile.qstashUrl.trim();
    void telegramApiFetch<{
      ok?: boolean;
      scheduledCount?: number;
      scheduledIds?: string[];
      cloudScheduledIds?: string[];
      qstashConfigured?: boolean;
      qstashRegionUrl?: string | null;
      recentDispatches?: TelegramDispatchEvent[];
      error?: string;
    }>('/api/telegram/schedule', {
      method: 'POST',
      body: {
        reminders,
        ...(effectiveToken ? { botToken: effectiveToken } : {}),
        ...(effectiveQStashToken ? { qstashToken: effectiveQStashToken } : {}),
        ...(effectiveQStashUrl ? { qstashUrl: effectiveQStashUrl } : {}),
      },
    }).then((result) => {
      if (!result.ok || !result.data) {
        lastSchedulePayloadRef.current = '';
        return;
      }
      const data = result.data;
      persistCloudScheduledIds(data.cloudScheduledIds);
      setTelegramStatus((prev) => ({
        ...prev,
        scheduledCount:
          typeof data.scheduledCount === 'number' ? data.scheduledCount : prev.scheduledCount,
        scheduledIds: Array.isArray(data.scheduledIds) ? data.scheduledIds : prev.scheduledIds,
        cloudScheduledIds: Array.isArray(data.cloudScheduledIds)
          ? data.cloudScheduledIds
          : prev.cloudScheduledIds,
        qstashConfigured:
          typeof data.qstashConfigured === 'boolean'
            ? data.qstashConfigured
            : prev.qstashConfigured,
        qstashRegionUrl:
          data.qstashRegionUrl !== undefined ? data.qstashRegionUrl : prev.qstashRegionUrl,
      }));
      if (data.recentDispatches && data.recentDispatches.length > 0) {
        void reconcileServerDispatches(data.recentDispatches);
      }
    });
  }, [
    telegramStatus.configured,
    telegramStatus.hasDefaultChatId,
    telegramStatus.qstashConfigured,
    store.profile.autoNotifyEnabled,
    store.profile.telegramBotToken,
    store.profile.telegramChatId,
    store.profile.qstashToken,
    store.profile.qstashUrl,
    armedAlarms,
    categoryMap,
    reconcileServerDispatches,
    persistCloudScheduledIds,
  ]);

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  // 1-second live alarm & countdown watchdog: keeps countdowns crisp and fires /api/telegram/tick on exact 00:00
  useEffect(() => {
    if (armedAlarms.length === 0) return;

    const triggerImmediateTick = () => {
      const now = Date.now();
      if (now - lastTickTriggeredAtRef.current < 3500) return;
      lastTickTriggeredAtRef.current = now;
      const effectiveToken = savedBotTokenRef.current.trim();
      const effectiveQStashToken = savedQStashTokenRef.current.trim();
      const effectiveQStashUrl = savedQStashUrlRef.current.trim();
      void telegramApiFetch<{
        ok?: boolean;
        scheduledCount?: number;
        scheduledIds?: string[];
        cloudScheduledIds?: string[];
        recentDispatches?: TelegramDispatchEvent[];
      }>('/api/telegram/tick', {
        method: 'POST',
        body: {
          ...(effectiveToken ? { botToken: effectiveToken } : {}),
          ...(effectiveQStashToken ? { qstashToken: effectiveQStashToken } : {}),
          ...(effectiveQStashUrl ? { qstashUrl: effectiveQStashUrl } : {}),
        },
      }).then((res) => {
        if (!res.ok || !res.data) return;
        persistCloudScheduledIds(res.data.cloudScheduledIds);
        setTelegramStatus((prev) => ({
          ...prev,
          scheduledCount:
            typeof res.data!.scheduledCount === 'number'
              ? res.data!.scheduledCount
              : prev.scheduledCount,
          scheduledIds: Array.isArray(res.data!.scheduledIds)
            ? res.data!.scheduledIds
            : prev.scheduledIds,
          cloudScheduledIds: Array.isArray(res.data!.cloudScheduledIds)
            ? res.data!.cloudScheduledIds
            : prev.cloudScheduledIds,
        }));
        if (res.data.recentDispatches && res.data.recentDispatches.length > 0) {
          void reconcileServerDispatches(res.data.recentDispatches);
        }
      });
    };

    const runTickCheck = () => {
      const now = Date.now();
      const tab = activeTabRef.current;
      const hasShortCountdown = armedAlarms.some((a) => a.triggerAtMs - now <= 3600_000);
      const hasDueCloud = armedAlarms.some((a) => a.syncedOnCloud && now >= a.triggerAtMs);
      if (tab === 'telegram' || (tab === 'tareas' && hasShortCountdown) || hasDueCloud) {
        setClockNowMs(now);
      }

      const hasDueLocal = armedAlarms.some((a) => !a.syncedOnCloud && now >= a.triggerAtMs);
      if (hasDueLocal && store.profile.autoNotifyEnabled) {
        const hasBot = telegramStatus.configured || Boolean(savedBotTokenRef.current.trim());
        const hasChat = Boolean(store.profile.telegramChatId.trim()) || telegramStatus.hasDefaultChatId;
        if (hasBot && hasChat) {
          triggerImmediateTick();
        } else {
          // Even if bot isn't connected yet, notify locally when a quick timer hits 00:00
          for (const alarm of armedAlarms) {
            if (alarm.kind === 'timer' && alarm.timer && !alarm.timer.fired && now >= alarm.triggerAtMs) {
              markQuickTimerFired(alarm.timer.id);
              if (soundEnabledRef.current) playGothicAlarmChime();
              setBannerFeedback({
                type: 'ok',
                text: `Temporizador finalizado: "${alarm.title}" (conecta tu bot para recibirlo también en Telegram).`,
              });
            }
          }
        }
      }
    };

    const stopTicker = createBackgroundTicker(runTickCheck, 1000);
    const handleWakeEvent = () => {
      if (document.visibilityState === 'visible') {
        setClockNowMs(Date.now());
        runTickCheck();
      }
    };
    document.addEventListener('visibilitychange', handleWakeEvent);
    window.addEventListener('online', handleWakeEvent);

    return () => {
      stopTicker();
      document.removeEventListener('visibilitychange', handleWakeEvent);
      window.removeEventListener('online', handleWakeEvent);
    };
  }, [
    armedAlarms,
    store.profile.autoNotifyEnabled,
    store.profile.telegramChatId,
    telegramStatus.configured,
    telegramStatus.hasDefaultChatId,
    reconcileServerDispatches,
    markQuickTimerFired,
  ]);

  // Live SSE keep-alive stream: keeps Cloud Run server CPU awake while alarms are armed & pushes instant dispatches
  useEffect(() => {
    const hasBot = telegramStatus.configured || Boolean(store.profile.telegramBotToken.trim());
    const hasChat = Boolean(store.profile.telegramChatId.trim()) || telegramStatus.hasDefaultChatId;
    if (
      typeof EventSource === 'undefined' ||
      !store.profile.autoNotifyEnabled ||
      !hasBot ||
      !hasChat ||
      armedAlarms.length === 0
    ) {
      setLiveStreamConnected(false);
      return;
    }

    const es = new EventSource('/api/telegram/stream');
    es.onopen = () => setLiveStreamConnected(true);
    es.onerror = () => setLiveStreamConnected(false);
    es.addEventListener('sync', (event) => {
      setLiveStreamConnected(true);
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          scheduledCount?: number;
          scheduledIds?: string[];
          cloudScheduledIds?: string[];
          qstashConfigured?: boolean;
          qstashRegionUrl?: string | null;
          recentDispatches?: TelegramDispatchEvent[];
          lastCronPingAt?: string | null;
        };
        persistCloudScheduledIds(payload.cloudScheduledIds);
        setTelegramStatus((prev) => ({
          ...prev,
          scheduledCount:
            typeof payload.scheduledCount === 'number'
              ? payload.scheduledCount
              : prev.scheduledCount,
          scheduledIds: Array.isArray(payload.scheduledIds)
            ? payload.scheduledIds
            : prev.scheduledIds,
          cloudScheduledIds: Array.isArray(payload.cloudScheduledIds)
            ? payload.cloudScheduledIds
            : prev.cloudScheduledIds,
          qstashConfigured:
            typeof payload.qstashConfigured === 'boolean'
              ? payload.qstashConfigured
              : prev.qstashConfigured,
          qstashRegionUrl:
            payload.qstashRegionUrl !== undefined ? payload.qstashRegionUrl : prev.qstashRegionUrl,
          lastCronPingAt:
            payload.lastCronPingAt !== undefined ? payload.lastCronPingAt : prev.lastCronPingAt,
        }));
        if (payload.recentDispatches && payload.recentDispatches.length > 0) {
          void reconcileServerDispatches(payload.recentDispatches);
        }
      } catch {
        // Ignore malformed SSE frame
      }
    });

    return () => {
      setLiveStreamConnected(false);
      es.close();
    };
  }, [
    telegramStatus.configured,
    telegramStatus.hasDefaultChatId,
    store.profile.autoNotifyEnabled,
    store.profile.telegramBotToken,
    store.profile.telegramChatId,
    armedAlarms.length,
    reconcileServerDispatches,
    persistCloudScheduledIds,
  ]);

  // Fallback background poll every 20s when alarms are active (if SSE is temporarily interrupted)
  useEffect(() => {
    if (!telegramStatus.configured || !store.profile.autoNotifyEnabled || armedAlarms.length === 0) {
      return;
    }
    const timer = setInterval(() => {
      void refreshTelegramStatus();
    }, 20_000);
    return () => clearInterval(timer);
  }, [
    telegramStatus.configured,
    store.profile.autoNotifyEnabled,
    armedAlarms.length,
    refreshTelegramStatus,
  ]);

  const handleDisconnectBot = useCallback(async () => {
    autoRehydratedTokenRef.current = '';
    store.clearSavedBotToken();
    clearCloudScheduledFlags();
    await telegramApiFetch<{ ok?: boolean }>('/api/telegram/session-bot', {
      method: 'DELETE',
    });
    lastSchedulePayloadRef.current = '';
    await refreshTelegramStatus();
  }, [store, clearCloudScheduledFlags, refreshTelegramStatus]);

  const handleSaveQStash = useCallback(
    async (qstashToken: string, qstashUrl: string) => {
      autoRehydratedQStashRef.current = `${qstashToken}|${qstashUrl}`;
      store.saveQStashCredentials(qstashToken, qstashUrl);
      lastSchedulePayloadRef.current = '';
      await refreshTelegramStatus();
    },
    [store, refreshTelegramStatus]
  );

  const handleDisconnectQStash = useCallback(async () => {
    autoRehydratedQStashRef.current = '';
    store.clearSavedQStash();
    clearCloudScheduledFlags();
    await telegramApiFetch<{ ok?: boolean }>('/api/telegram/qstash', {
      method: 'DELETE',
    });
    lastSchedulePayloadRef.current = '';
    await refreshTelegramStatus();
  }, [store, clearCloudScheduledFlags, refreshTelegramStatus]);

  const handleToggleTaskComplete = useCallback(
    async (task: TaskItem) => {
      try {
        await toggleTaskComplete(task);
      } catch (err) {
        setBannerFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'No se pudo actualizar el estado de la tarea.',
        });
      }
    },
    [toggleTaskComplete]
  );

  const handleDeleteTask = useCallback(
    async (task: TaskItem) => {
      try {
        await deleteTask(task);
        setSelectedTaskId((curr) => (curr === task.id ? null : curr));
        setBannerFeedback({
          type: 'ok',
          text: `Tarea "${task.title}" eliminada del grimorio.`,
        });
      } catch (err) {
        setBannerFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'No se pudo eliminar la tarea.',
        });
      }
    },
    [deleteTask]
  );

  const handleSendTestMessage = useCallback(
    async (chatId: string, botTokenOverride?: string) => {
      const text = [
        'NOCTURNE GRIMOIRE — PRUEBA DE CONEXIÓN',
        '────────────────────────',
        'Tu bot de Telegram está enlazado correctamente y listo para disparar alarmas y temporizadores.',
      ].join('\n');
      await sendTelegramText(
        chatId,
        text,
        {
          taskId: '',
          taskTitle: 'Prueba de conexión del bot',
        },
        botTokenOverride
      );
    },
    [sendTelegramText]
  );

  const handleSendDailyDigest = useCallback(
    async (chatId: string, botTokenOverride?: string) => {
      const pending = filterAndSortTasks(store.tasks, {
        statusFilter: 'pendientes',
        categoryId: 'todas',
        searchQuery: '',
        priorityFilter: 'todas',
      });
      const lines = pending.slice(0, 12).map((t) => {
        const cat = categoryMap.get(t.categoryId)?.name || 'General';
        return `• [${cat}] ${t.title} (${formatRelativeCountdown(t.dueAt)})`;
      });
      const text = [
        `NOCTURNE GRIMOIRE — RESUMEN DE PENDIENTES (${pending.length})`,
        '────────────────────────',
        ...lines,
      ].join('\n');
      await sendTelegramText(
        chatId,
        text,
        {
          taskId: '',
          taskTitle: `Resumen de pendientes (${pending.length})`,
        },
        botTokenOverride
      );
    },
    [store.tasks, categoryMap, sendTelegramText]
  );

  function openNewTaskModal(dateKey?: string) {
    setEditingTask(null);
    setInitialDateKey(dateKey ?? null);
    setIsTaskModalOpen(true);
  }

  function openEditTaskModal(task: TaskItem) {
    setSelectedTaskId(null);
    setEditingTask(task);
    setInitialDateKey(null);
    setIsTaskModalOpen(true);
  }

  const navItems: Array<{ id: ActiveTab; label: string }> = [
    { id: 'tareas', label: 'Tareas' },
    { id: 'calendario', label: 'Calendario' },
    { id: 'categorias', label: 'Categorías' },
    { id: 'perfil', label: 'Perfil' },
    { id: 'telegram', label: 'Telegram' },
  ];

  return (
    <div className="relative min-h-screen flex flex-col text-[#EDE3CE]">
      <CathedralBackdrop />

      {/* 3-Zone Top Bar: [Brand] — [5 Nav Links] — [1 Primary CTA] */}
      <header className="relative z-20 border-b border-[#6E5321]/75 bg-[#090C14]/92 backdrop-blur-sm">
        <div className="max-w-[1280px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4 sm:gap-8">
          <button
            type="button"
            onClick={() => setActiveTab('tareas')}
            className="cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-[#E6C67A]"
          >
            <CrescentBrandMark />
          </button>

          <nav
            aria-label="Navegación principal"
            className="hidden md:flex items-center gap-6"
          >
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`relative py-2 font-gothic text-sm font-semibold tracking-[0.1em] uppercase transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-[#E6C67A] ${
                    active
                      ? 'text-[#F5EAD6]'
                      : 'text-[#A99F8C] hover:text-[#E6C67A]'
                  }`}
                >
                  {item.label}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 -bottom-[1px] h-[2px] bg-gradient-to-r from-transparent via-[#C82333] to-transparent"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => openNewTaskModal()}
              className="inline-flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-1.5 sm:py-2 text-[11px] sm:text-xs font-gothic font-bold tracking-[0.08em] sm:tracking-[0.1em] uppercase border border-[#C8A253] bg-[#8A1620] hover:bg-[#A61C28] text-[#F7EFE0] cursor-pointer transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-[#E6C67A]"
            >
              <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              Nueva tarea
            </button>
          </div>
        </div>

        <nav
          aria-label="Navegación móvil"
          className="md:hidden border-t border-[#6E5321]/45 px-2.5 py-1.5 flex items-center justify-between gap-1 bg-[#0B0E17]"
        >
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`px-1 py-2 text-center font-gothic text-[10px] font-semibold tracking-[0.04em] uppercase whitespace-nowrap cursor-pointer ${
                  active
                    ? 'text-[#F5EAD6] border-b-2 border-[#C82333]'
                    : 'text-[#A99F8C]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      {/* Main Viewport */}
      <main className="relative z-10 flex-1 max-w-[1280px] w-full mx-auto px-4 sm:px-6 py-5 sm:py-6 space-y-5">
        {bannerFeedback && (
          <div
            role="status"
            className={`px-4 py-3 text-sm font-mono border flex items-center justify-between gap-4 ${
              bannerFeedback.type === 'ok'
                ? 'bg-[#102536] border-[#3B82C4] text-[#D8ECFF]'
                : 'bg-[#361017] border-[#9E1B24] text-[#F8C6CB]'
            }`}
          >
            <span>{bannerFeedback.text}</span>
            <button
              type="button"
              onClick={() => setBannerFeedback(null)}
              className="text-xs underline cursor-pointer shrink-0"
            >
              Cerrar
            </button>
          </div>
        )}

        <BloodDripDivider />

        {/* SCREEN 1: TAREAS */}
        {activeTab === 'tareas' && (
          <section
            aria-label="Lista de tareas"
            className="gothic-stone-panel relative border border-[#6E5321]/80 p-4 sm:p-6 space-y-5"
          >
            <GothicCornerFiligree position="tl" tone="gold" />
            <GothicCornerFiligree position="tr" tone="gold" />
            <GothicCornerFiligree position="bl" tone="gold" />
            <GothicCornerFiligree position="br" tone="gold" />

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h1 className="font-gothic text-xl sm:text-2xl font-bold tracking-[0.08em] text-[#F2E6CE]">
                  Grimorio de Tareas
                </h1>
                <p className="text-sm text-[#A99F8C]">
                  Pulsa cualquier tarea para abrir su pergamino con notas, imágenes locales y enlaces guardados.
                </p>
              </div>

              <div className="relative w-full sm:w-72 shrink-0">
                <Search
                  aria-hidden="true"
                  className="w-4 h-4 text-[#A99F8C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                />
                <input
                  type="search"
                  aria-label="Buscar tareas"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar tarea..."
                  className="w-full pl-9 pr-3 py-2 bg-[#090C14] border border-[#6E5321]/75 text-sm text-[#EDE3CE] placeholder:text-[#777165] focus:outline-none focus:border-[#E6C67A]"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#C8A253]/20">
              <div
                role="tablist"
                aria-label="Filtrar por estado"
                className="flex items-center justify-between w-full sm:inline-flex sm:w-auto gap-0.5 sm:gap-1 bg-[#090C14] p-1 border border-[#6E5321]/55"
              >
                {(
                  [
                    { id: 'todas', label: 'Todas' },
                    { id: 'pendientes', label: 'Pendientes' },
                    { id: 'proximas', label: 'Próximas' },
                    { id: 'completadas', label: 'Completadas' },
                  ] as const
                ).map((tab) => {
                  const active = statusFilter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      role="tab"
                      aria-selected={active}
                      type="button"
                      onClick={() => setStatusFilter(tab.id)}
                      className={`px-2 sm:px-3 py-2 sm:py-1.5 text-[11px] sm:text-xs font-mono text-center cursor-pointer transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#8A1620] text-[#F7EFE0] font-semibold'
                          : 'text-[#A99F8C] hover:text-[#EDE3CE]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center justify-between sm:justify-start gap-2">
                <label htmlFor="priority-filter" className="text-xs font-mono text-[#A99F8C]">
                  Prioridad
                </label>
                <select
                  id="priority-filter"
                  value={priorityFilter}
                  onChange={(e) =>
                    setPriorityFilter(e.target.value as 'todas' | TaskPriority)
                  }
                  className="px-2.5 py-1.5 bg-[#090C14] border border-[#6E5321]/70 text-xs font-mono text-[#EDE3CE] focus:outline-none focus:border-[#E6C67A]"
                >
                  <option value="todas">Todas</option>
                  <option value="critica">Crítica</option>
                  <option value="alta">Alta</option>
                  <option value="media">Media</option>
                  <option value="baja">Baja</option>
                </select>
              </div>
            </div>

            <div
              aria-label="Filtrar por categoría"
              className="flex items-center gap-2 overflow-x-auto pb-1"
            >
              <button
                type="button"
                onClick={() => setCategoryFilter('todas')}
                aria-pressed={categoryFilter === 'todas'}
                className={`px-3 py-1.5 text-xs font-mono border cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                  categoryFilter === 'todas'
                    ? 'border-[#E6C67A] bg-[#201A14] text-[#F5EAD6]'
                    : 'border-[#2E374D] bg-[#0C101A] text-[#A99F8C] hover:text-[#EDE3CE]'
                }`}
              >
                Todas ({store.tasks.length})
              </button>
              {store.categories.map((cat) => {
                const active = categoryFilter === cat.id;
                const count = store.tasks.filter((t) => t.categoryId === cat.id).length;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setCategoryFilter(active ? 'todas' : cat.id)}
                    aria-pressed={active}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-mono border cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                      active
                        ? 'border-[#E6C67A] bg-[#1D1821] text-[#F5EAD6]'
                        : 'border-[#2E374D] bg-[#0C101A] text-[#A99F8C] hover:text-[#EDE3CE]'
                    }`}
                  >
                    <CategorySigilIcon sigil={cat.sigil} color={cat.color} size={14} />
                    <span>{cat.name}</span>
                    <span className="tabular-nums text-[#8E8677]">{count}</span>
                  </button>
                );
              })}
            </div>

            {visibleTasks.length === 0 ? (
              <div className="py-12 px-4 text-center border border-dashed border-[#6E5321]/60 bg-[#0B0E17]/70 space-y-3">
                <p className="font-gothic text-base font-bold text-[#E6C67A]">
                  No hay tareas en esta vista
                </p>
                <p className="text-sm text-[#A99F8C] max-w-md mx-auto">
                  {searchQuery || categoryFilter !== 'todas' || statusFilter !== 'todas'
                    ? 'Prueba limpiando los filtros actuales o agrega una nueva tarea en esta categoría.'
                    : 'Registra tu primera tarea con enlaces, imágenes locales y alarma o temporizador por Telegram.'}
                </p>
                <div className="flex items-center justify-center gap-3 pt-1">
                  {(searchQuery || categoryFilter !== 'todas' || statusFilter !== 'todas') && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setCategoryFilter('todas');
                        setStatusFilter('todas');
                        setPriorityFilter('todas');
                      }}
                      className="px-4 py-2 text-xs font-mono border border-[#6E5321] text-[#EDE3CE] hover:bg-[#171E2E] cursor-pointer"
                    >
                      Limpiar filtros
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openNewTaskModal()}
                    className="px-4 py-2 text-xs font-gothic font-bold uppercase tracking-wider border border-[#C8A253] bg-[#8A1620] hover:bg-[#A61C28] text-[#F7EFE0] cursor-pointer"
                  >
                    Crear tarea
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5" data-testid="task-list">
                {visibleTasks.map((task) => {
                  const cat = categoryMap.get(task.categoryId);
                  const overdue = isTaskOverdue(task, clockNowMs);
                  const done = task.status === 'completada';
                  const triggerMs = computeTaskReminderTriggerMs(
                    task,
                    store.profile.reminderMinutesBefore
                  );
                  const showLiveTimer =
                    !done &&
                    task.reminderEnabled &&
                    !task.notified &&
                    triggerMs !== null &&
                    triggerMs > clockNowMs &&
                    triggerMs - clockNowMs <= 3600_000;

                  return (
                    <div
                      key={task.id}
                      className="grimoire-row border border-[#313B52]/90 px-3.5 py-3 flex items-center gap-3.5"
                    >
                      <button
                        type="button"
                        onClick={() => void handleToggleTaskComplete(task)}
                        aria-label={
                          done
                            ? `Marcar "${task.title}" como pendiente`
                            : `Marcar "${task.title}" como completada`
                        }
                        aria-pressed={done}
                        className={`w-10 h-10 sm:w-8 sm:h-8 shrink-0 border flex items-center justify-center cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-[#E6C67A] ${
                          done
                            ? 'bg-[#2E6EA3] border-[#7CC8FF] text-[#F5EAD6]'
                            : 'bg-[#090C14] border-[#C8A253]/75 hover:border-[#E6C67A] text-transparent hover:text-[#C8A253]/60'
                        }`}
                      >
                        <Check className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setSelectedTaskId(task.id)}
                        className="flex-1 min-w-0 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-[#E6C67A]"
                      >
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono text-[#A99F8C] tabular-nums">
                          <span className="text-[#E6C67A]">
                            NO .{String(task.entryNumber).padStart(3, '0')}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1 text-[#DDD2BC]">
                            <CategorySigilIcon
                              sigil={cat?.sigil || 'crest'}
                              color={cat?.color || '#C8A253'}
                              size={12}
                            />
                            {cat?.name || 'General'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              task.priority === 'critica'
                                ? 'text-[#F05A66] font-semibold'
                                : task.priority === 'alta'
                                  ? 'text-[#E6C67A]'
                                  : 'text-[#A99F8C]'
                            }
                          >
                            {PRIORITY_LABELS[task.priority]}
                          </span>
                          {task.reminderEnabled && task.dueAt && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="inline-flex items-center gap-1 text-[#7CC8FF]">
                                {task.reminderMode === 'temporizador' ? (
                                  <Timer className="w-3 h-3" />
                                ) : showLiveTimer ? (
                                  <AlarmClock className="w-3 h-3" />
                                ) : (
                                  <Bell className="w-3 h-3" />
                                )}
                                {task.notified
                                  ? 'Notificada'
                                  : showLiveTimer && triggerMs !== null
                                    ? `Alarma ${formatLiveCountdown(triggerMs, clockNowMs)}`
                                    : task.reminderMode === 'temporizador'
                                      ? 'Temporizador'
                                      : 'Alarma Telegram'}
                              </span>
                            </>
                          )}
                          {task.links.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="inline-flex items-center gap-1 text-[#E6C67A]">
                                <Link2 className="w-3 h-3" />
                                {task.links.length} enlace{task.links.length === 1 ? '' : 's'}
                              </span>
                            </>
                          )}
                          {task.images.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="inline-flex items-center gap-1 text-[#D8ECFF]">
                                <ImageIcon className="w-3 h-3" />
                                {task.images.length} img
                              </span>
                            </>
                          )}
                        </div>

                        <div
                          className={`mt-0.5 font-gothic text-[15px] sm:text-base font-semibold leading-snug truncate ${
                            done
                              ? 'line-through text-[#857F73]'
                              : 'text-[#F2E6CE]'
                          }`}
                        >
                          {task.title}
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs font-mono tabular-nums">
                          <span
                            className={
                              done
                                ? 'text-[#7CC8FF]'
                                : overdue
                                  ? 'text-[#F05A66] font-semibold'
                                  : 'text-[#A99F8C]'
                            }
                          >
                            {done ? 'Completada' : formatRelativeCountdown(task.dueAt, clockNowMs)}
                          </span>
                          <span aria-hidden="true" className="text-[#565E70]">
                            ·
                          </span>
                          <span className="text-[#8E8677]">+{task.xpReward} EXP</span>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleSendTaskTelegram(task)}
                        disabled={sendingTelegramTaskId === task.id}
                        aria-label={`Enviar recordatorio de "${task.title}" a Telegram`}
                        title="Enviar recordatorio a Telegram"
                        className="w-10 h-10 sm:w-9 sm:h-9 shrink-0 flex items-center justify-center border border-[#3B82C4]/55 bg-[#102038] hover:bg-[#19355C] text-[#9FD2FF] disabled:opacity-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#67B8F7]"
                      >
                        <Send className="w-4 h-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* SCREEN 2: CALENDARIO */}
        {activeTab === 'calendario' && (
          <CalendarView
            tasks={store.tasks}
            categories={store.categories}
            onSelectTask={(task) => setSelectedTaskId(task.id)}
            onToggleTaskComplete={(task) => void handleToggleTaskComplete(task)}
            onCreateTaskForDate={(dateKey) => openNewTaskModal(dateKey)}
          />
        )}

        {/* SCREEN 3: CATEGORÍAS */}
        {activeTab === 'categorias' && (
          <CategoriesView
            categories={store.categories}
            tasks={store.tasks}
            onSaveCategory={async (payload) => {
              await store.saveCategory(payload);
              setBannerFeedback({
                type: 'ok',
                text: `Categoría "${payload.name}" guardada en el grimorio.`,
              });
            }}
            onDeleteCategory={async (cat) => {
              try {
                await store.deleteCategory(cat);
                if (categoryFilter === cat.id) setCategoryFilter('todas');
                setBannerFeedback({
                  type: 'ok',
                  text: `Categoría "${cat.name}" eliminada.`,
                });
              } catch (err) {
                setBannerFeedback({
                  type: 'err',
                  text: err instanceof Error ? err.message : 'No se pudo eliminar la categoría.',
                });
              }
            }}
            onFilterByCategory={(catId) => {
              setCategoryFilter(catId);
              setActiveTab('tareas');
            }}
          />
        )}

        {/* SCREEN 4: PERFIL (Personal Local-Only Profile + Castle Minimap + Chronicle) */}
        {activeTab === 'perfil' && (
          <ProfileView
            profile={store.profile}
            stats={hudStats}
            rooms={castleRooms}
            tasks={store.tasks}
            categories={store.categories}
            telegramConnected={telegramStatus.configured}
            activeCategoryFilter={categoryFilter}
            onUpdateDisplayName={store.updateDisplayName}
            onSelectCastleCategory={(catId) => {
              setCategoryFilter(catId);
              setActiveTab('tareas');
            }}
            onReopenTask={(t) => void handleToggleTaskComplete(t)}
            onDeleteTask={(t) => void handleDeleteTask(t)}
          />
        )}

        {/* SCREEN 5: TELEGRAM (Unified Direct Token + Chat ID + Live Alarms/Timers + History) */}
        {activeTab === 'telegram' && (
          <TelegramView
            profile={store.profile}
            serverStatus={telegramStatus}
            liveStreamConnected={liveStreamConnected}
            statusError={telegramStatusError}
            logs={store.logs}
            armedAlarms={armedAlarms}
            clockNowMs={clockNowMs}
            pendingCount={hudStats.pendingCount}
            onRefreshStatus={refreshTelegramStatus}
            onSavePreferences={async (prefs) => {
              await store.saveTelegramPreferences(prefs);
            }}
            onDisconnectBot={handleDisconnectBot}
            onSaveQStash={handleSaveQStash}
            onDisconnectQStash={handleDisconnectQStash}
            onSendTestMessage={handleSendTestMessage}
            onSendDailyDigest={handleSendDailyDigest}
            onStartQuickTimer={(label, durationSec) => {
              store.addQuickTimer(label, durationSec);
              setClockNowMs(Date.now());
            }}
            onCancelQuickTimer={(timerId) => {
              store.cancelQuickTimer(timerId);
              void telegramApiFetch(`/api/telegram/schedule/${encodeURIComponent(timerId)}`, {
                method: 'DELETE',
              });
            }}
            onSendTaskNow={handleSendTaskTelegram}
          />
        )}
      </main>

      {/* ON-DEMAND PARCHMENT DETAIL OVERLAY */}
      <ParchmentDossier
        task={selectedTask}
        category={selectedTask ? categoryMap.get(selectedTask.categoryId) : undefined}
        defaultReminderMinutes={store.profile.reminderMinutesBefore}
        sendingTelegram={
          Boolean(selectedTask) && sendingTelegramTaskId === selectedTask?.id
        }
        onClose={() => setSelectedTaskId(null)}
        onToggleComplete={(t) => void handleToggleTaskComplete(t)}
        onEdit={openEditTaskModal}
        onDelete={(t) => void handleDeleteTask(t)}
        onSendTelegram={(t) => void handleSendTaskTelegram(t)}
      />

      {/* CREATE / EDIT TASK PARCHMENT MODAL */}
      <TaskModal
        isOpen={isTaskModalOpen}
        editingTask={editingTask}
        categories={store.categories}
        defaultCategoryId={categoryFilter}
        initialDateKey={initialDateKey}
        defaultReminderMinutes={store.profile.reminderMinutesBefore}
        onClose={() => {
          setIsTaskModalOpen(false);
          setEditingTask(null);
          setInitialDateKey(null);
        }}
        onSave={async (payload) => {
          const saved = await store.saveTask(payload);
          setClockNowMs(Date.now());
          setBannerFeedback({
            type: 'ok',
            text: payload.id
              ? `Tarea "${saved.title}" actualizada.`
              : saved.dueAt && saved.reminderEnabled
                ? saved.reminderMode === 'temporizador'
                  ? `Temporizador "${saved.title}" iniciado con alerta en Telegram.`
                  : `Alarma "${saved.title}" programada en Telegram.`
                : `Tarea "${saved.title}" agregada al grimorio.`,
          });
        }}
      />
    </div>
  );
}
