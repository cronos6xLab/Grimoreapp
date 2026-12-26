import { useCallback, useEffect, useState } from 'react';
import {
  createSeedTasks,
  DEFAULT_CATEGORIES,
  DEFAULT_NOTIFICATION_LOGS,
  DEFAULT_PROFILE,
} from '../data/seedData';
import type {
  CategorySigil,
  NotificationLog,
  QuickTimerItem,
  ReminderMode,
  TaskCategory,
  TaskItem,
  TaskPriority,
  UserProfile,
} from '../types/grimoire';
import {
  calculateLevelFromXp,
  generateSafeId,
  getXpForPriority,
} from '../utils/grimoireLogic';
import { deleteVaultImage } from '../utils/localImageVault';

const LOCAL_STORAGE_KEY = 'nocturne_grimoire_v2';
const LEGACY_STORAGE_KEY = 'nocturne_grimoire_v1';

interface LocalSnapshot {
  categories: TaskCategory[];
  tasks: TaskItem[];
  profile: UserProfile;
  logs: NotificationLog[];
  quickTimers: QuickTimerItem[];
}

function hydrateProfile(raw?: Partial<UserProfile>): UserProfile {
  return {
    ...DEFAULT_PROFILE,
    ...(raw ?? {}),
    ownerId: 'local',
    telegramBotToken: typeof raw?.telegramBotToken === 'string' ? raw.telegramBotToken : '',
    telegramChatId: typeof raw?.telegramChatId === 'string' ? raw.telegramChatId : '',
    qstashToken: typeof raw?.qstashToken === 'string' ? raw.qstashToken : '',
    qstashUrl: typeof raw?.qstashUrl === 'string' ? raw.qstashUrl : '',
    reminderMinutesBefore:
      typeof raw?.reminderMinutesBefore === 'number' && Number.isFinite(raw.reminderMinutesBefore)
        ? Math.max(0, raw.reminderMinutesBefore)
        : DEFAULT_PROFILE.reminderMinutesBefore,
    autoNotifyEnabled:
      typeof raw?.autoNotifyEnabled === 'boolean' ? raw.autoNotifyEnabled : true,
    soundAlertsEnabled:
      typeof raw?.soundAlertsEnabled === 'boolean' ? raw.soundAlertsEnabled : true,
  };
}

function readLocalState(): LocalSnapshot {
  try {
    const raw =
      window.localStorage.getItem(LOCAL_STORAGE_KEY) ||
      window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalSnapshot>;
      if (
        Array.isArray(parsed.categories) &&
        parsed.categories.length > 0 &&
        Array.isArray(parsed.tasks)
      ) {
        return {
          categories: parsed.categories,
          tasks: parsed.tasks.map((t) => ({
            ...t,
            links: Array.isArray(t.links) ? t.links : [],
            images: Array.isArray(t.images) ? t.images : [],
          })),
          profile: hydrateProfile(parsed.profile),
          logs: Array.isArray(parsed.logs) ? parsed.logs : [],
          quickTimers: Array.isArray(parsed.quickTimers) ? parsed.quickTimers : [],
        };
      }
    }
  } catch {
    // Fallback to clean seed data if localStorage is unavailable or corrupted
  }
  return {
    categories: DEFAULT_CATEGORIES,
    tasks: createSeedTasks(),
    profile: DEFAULT_PROFILE,
    logs: DEFAULT_NOTIFICATION_LOGS,
    quickTimers: [],
  };
}

function writeLocalState(snapshot: LocalSnapshot) {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors in restricted environments
  }
}

export function useGrimoireStore() {
  const [initialLocal] = useState<LocalSnapshot>(() => readLocalState());
  const [categories, setCategories] = useState<TaskCategory[]>(initialLocal.categories);
  const [tasks, setTasks] = useState<TaskItem[]>(initialLocal.tasks);
  const [profile, setProfile] = useState<UserProfile>(initialLocal.profile);
  const [logs, setLogs] = useState<NotificationLog[]>(initialLocal.logs);
  const [quickTimers, setQuickTimers] = useState<QuickTimerItem[]>(initialLocal.quickTimers);

  // Persist all personal data locally in localStorage (images live in IndexedDB)
  useEffect(() => {
    writeLocalState({ categories, tasks, profile, logs, quickTimers });
  }, [categories, tasks, profile, logs, quickTimers]);

  const saveTask = useCallback(
    async (payload: {
      id?: string;
      title: string;
      notes: string;
      categoryId: string;
      priority: TaskPriority;
      dueAt: string;
      reminderEnabled: boolean;
      reminderOffsetMinutes?: number;
      reminderMode?: ReminderMode;
      links: TaskItem['links'];
      images: TaskItem['images'];
    }): Promise<TaskItem> => {
      const xpReward = getXpForPriority(payload.priority);
      const nowIso = new Date().toISOString();

      if (payload.id) {
        let updatedTask: TaskItem | null = null;
        let removedImageUrls: string[] = [];

        setTasks((prev) =>
          prev.map((t) => {
            if (t.id !== payload.id) return t;
            const nextImageUrls = new Set(payload.images.map((img) => img.url));
            removedImageUrls = t.images
              .map((img) => img.url)
              .filter((url) => !nextImageUrls.has(url));

            const scheduleChanged =
              payload.dueAt !== t.dueAt ||
              payload.reminderOffsetMinutes !== t.reminderOffsetMinutes ||
              payload.reminderMode !== t.reminderMode ||
              (payload.reminderEnabled && !t.reminderEnabled);

            updatedTask = {
              ...t,
              title: payload.title,
              notes: payload.notes,
              categoryId: payload.categoryId,
              priority: payload.priority,
              dueAt: payload.dueAt,
              reminderEnabled: payload.reminderEnabled,
              reminderOffsetMinutes: payload.reminderOffsetMinutes,
              reminderMode: payload.reminderMode,
              notified: scheduleChanged ? false : t.notified,
              cloudScheduledTriggerMs: scheduleChanged ? undefined : t.cloudScheduledTriggerMs,
              xpReward,
              links: payload.links,
              images: payload.images,
              updatedAt: nowIso,
            };
            return updatedTask;
          })
        );

        for (const removedUrl of removedImageUrls) {
          void deleteVaultImage(removedUrl);
        }

        return (
          updatedTask ?? {
            id: payload.id,
            ownerId: 'local',
            entryNumber: 1,
            title: payload.title,
            notes: payload.notes,
            categoryId: payload.categoryId,
            priority: payload.priority,
            status: 'pendiente',
            dueAt: payload.dueAt,
            reminderEnabled: payload.reminderEnabled,
            reminderOffsetMinutes: payload.reminderOffsetMinutes,
            reminderMode: payload.reminderMode,
            notified: false,
            xpReward,
            links: payload.links,
            images: payload.images,
            createdAt: nowIso,
            updatedAt: nowIso,
          }
        );
      }

      const nextEntry = tasks.reduce((max, t) => Math.max(max, t.entryNumber), 0) + 1;
      const newId = generateSafeId('task');
      const created: TaskItem = {
        id: newId,
        ownerId: 'local',
        entryNumber: nextEntry,
        title: payload.title,
        notes: payload.notes,
        categoryId: payload.categoryId,
        priority: payload.priority,
        status: 'pendiente',
        dueAt: payload.dueAt,
        reminderEnabled: payload.reminderEnabled,
        reminderOffsetMinutes: payload.reminderOffsetMinutes,
        reminderMode: payload.reminderMode,
        notified: false,
        xpReward,
        links: payload.links,
        images: payload.images,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      setTasks((prev) => [created, ...prev]);
      return created;
    },
    [tasks]
  );

  const toggleTaskComplete = useCallback(async (task: TaskItem) => {
    const nextStatus = task.status === 'completada' ? 'pendiente' : 'completada';
    const nowIso = new Date().toISOString();
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id ? { ...t, status: nextStatus, updatedAt: nowIso } : t
      )
    );
    setProfile((prev) => {
      const nextXp = Math.max(
        0,
        prev.xp + (nextStatus === 'completada' ? task.xpReward : -task.xpReward)
      );
      return {
        ...prev,
        xp: nextXp,
        level: calculateLevelFromXp(nextXp).level,
        updatedAt: nowIso,
      };
    });
  }, []);

  const markTaskNotified = useCallback(async (task: TaskItem) => {
    const nowIso = new Date().toISOString();
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? { ...t, notified: true, cloudScheduledTriggerMs: undefined, updatedAt: nowIso }
          : t
      )
    );
  }, []);

  const markAlarmsCloudScheduled = useCallback(
    (entries: Array<{ id: string; triggerAtMs: number }>) => {
      if (entries.length === 0) return;
      const byId = new Map(entries.map((e) => [e.id, e.triggerAtMs]));
      setTasks((prev) => {
        let changed = false;
        const next = prev.map((t) => {
          const triggerMs = byId.get(t.id);
          if (triggerMs !== undefined && t.cloudScheduledTriggerMs !== triggerMs) {
            changed = true;
            return { ...t, cloudScheduledTriggerMs: triggerMs };
          }
          return t;
        });
        return changed ? next : prev;
      });
      setQuickTimers((prev) => {
        let changed = false;
        const next = prev.map((qt) => {
          const triggerMs = byId.get(qt.id);
          if (triggerMs !== undefined && qt.cloudScheduledTriggerMs !== triggerMs) {
            changed = true;
            return { ...qt, cloudScheduledTriggerMs: triggerMs };
          }
          return qt;
        });
        return changed ? next : prev;
      });
    },
    []
  );

  const clearCloudScheduledFlags = useCallback(() => {
    setTasks((prev) =>
      prev.some((t) => t.cloudScheduledTriggerMs !== undefined)
        ? prev.map((t) =>
            t.cloudScheduledTriggerMs !== undefined
              ? { ...t, cloudScheduledTriggerMs: undefined }
              : t
          )
        : prev
    );
    setQuickTimers((prev) =>
      prev.some((qt) => qt.cloudScheduledTriggerMs !== undefined)
        ? prev.map((qt) =>
            qt.cloudScheduledTriggerMs !== undefined
              ? { ...qt, cloudScheduledTriggerMs: undefined }
              : qt
          )
        : prev
    );
  }, []);

  const deleteTask = useCallback(async (task: TaskItem) => {
    for (const img of task.images) {
      void deleteVaultImage(img.url);
    }
    setTasks((prev) => prev.filter((t) => t.id !== task.id));
  }, []);

  const saveCategory = useCallback(
    async (payload: {
      id?: string;
      name: string;
      description: string;
      sigil: CategorySigil;
      color: string;
      wingCode: string;
    }) => {
      const nowIso = new Date().toISOString();
      if (payload.id) {
        setCategories((prev) =>
          prev.map((c) =>
            c.id === payload.id ? { ...c, ...payload, updatedAt: nowIso } : c
          )
        );
        return;
      }
      const newCat: TaskCategory = {
        id: generateSafeId('cat'),
        ownerId: 'local',
        name: payload.name,
        description: payload.description,
        sigil: payload.sigil,
        color: payload.color,
        wingCode: payload.wingCode,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      setCategories((prev) => [...prev, newCat]);
    },
    []
  );

  const deleteCategory = useCallback(
    async (category: TaskCategory) => {
      if (categories.length <= 1) return;
      const fallbackCat = categories.find((c) => c.id !== category.id);
      setCategories((prev) => prev.filter((c) => c.id !== category.id));
      if (fallbackCat) {
        setTasks((prev) =>
          prev.map((t) =>
            t.categoryId === category.id ? { ...t, categoryId: fallbackCat.id } : t
          )
        );
      }
    },
    [categories]
  );

  const saveTelegramPreferences = useCallback(
    async (prefs: {
      telegramBotToken?: string;
      telegramChatId: string;
      reminderMinutesBefore: number;
      autoNotifyEnabled: boolean;
      soundAlertsEnabled?: boolean;
    }) => {
      const nowIso = new Date().toISOString();
      setProfile((prev) => ({
        ...prev,
        telegramBotToken:
          prefs.telegramBotToken !== undefined ? prefs.telegramBotToken : prev.telegramBotToken,
        telegramChatId: prefs.telegramChatId,
        reminderMinutesBefore: prefs.reminderMinutesBefore,
        autoNotifyEnabled: prefs.autoNotifyEnabled,
        soundAlertsEnabled:
          prefs.soundAlertsEnabled !== undefined
            ? prefs.soundAlertsEnabled
            : prev.soundAlertsEnabled,
        updatedAt: nowIso,
      }));
    },
    []
  );

  const clearSavedBotToken = useCallback(() => {
    const nowIso = new Date().toISOString();
    setProfile((prev) => ({
      ...prev,
      telegramBotToken: '',
      updatedAt: nowIso,
    }));
  }, []);

  const saveQStashCredentials = useCallback((qstashToken: string, qstashUrl: string) => {
    const nowIso = new Date().toISOString();
    setProfile((prev) => ({
      ...prev,
      qstashToken,
      qstashUrl,
      updatedAt: nowIso,
    }));
  }, []);

  const clearSavedQStash = useCallback(() => {
    const nowIso = new Date().toISOString();
    setProfile((prev) => ({
      ...prev,
      qstashToken: '',
      qstashUrl: '',
      updatedAt: nowIso,
    }));
  }, []);

  const updateDisplayName = useCallback((displayName: string) => {
    const cleaned = displayName.trim().slice(0, 80);
    if (!cleaned) return;
    setProfile((prev) => ({
      ...prev,
      displayName: cleaned,
      updatedAt: new Date().toISOString(),
    }));
  }, []);

  const recordNotificationLog = useCallback(
    async (entry: {
      taskId: string;
      taskTitle: string;
      chatId: string;
      deliveryStatus: 'enviada' | 'error';
      detail: string;
    }) => {
      const nowIso = new Date().toISOString();
      const newId = generateSafeId('notif');
      setLogs((prev) => [
        {
          id: newId,
          ownerId: 'local',
          ...entry,
          createdAt: nowIso,
        },
        ...prev.slice(0, 49),
      ]);
    },
    []
  );

  const addQuickTimer = useCallback((label: string, durationSec: number): QuickTimerItem => {
    const safeDuration = Math.max(5, Math.min(24 * 3600, Math.round(durationSec)));
    const now = Date.now();
    const item: QuickTimerItem = {
      id: generateSafeId('timer'),
      label: label.trim().slice(0, 80) || 'Temporizador del grimorio',
      triggerAtMs: now + safeDuration * 1000,
      durationSec: safeDuration,
      createdAt: new Date(now).toISOString(),
      fired: false,
    };
    setQuickTimers((prev) => [item, ...prev.filter((t) => !t.fired).slice(0, 11)]);
    return item;
  }, []);

  const markQuickTimerFired = useCallback((timerId: string) => {
    setQuickTimers((prev) =>
      prev.map((t) =>
        t.id === timerId ? { ...t, fired: true, cloudScheduledTriggerMs: undefined } : t
      )
    );
  }, []);

  const cancelQuickTimer = useCallback((timerId: string) => {
    setQuickTimers((prev) => prev.filter((t) => t.id !== timerId));
  }, []);

  return {
    categories,
    tasks,
    profile,
    logs,
    quickTimers,
    saveTask,
    toggleTaskComplete,
    markTaskNotified,
    markAlarmsCloudScheduled,
    clearCloudScheduledFlags,
    deleteTask,
    saveCategory,
    deleteCategory,
    saveTelegramPreferences,
    clearSavedBotToken,
    saveQStashCredentials,
    clearSavedQStash,
    updateDisplayName,
    recordNotificationLog,
    addQuickTimer,
    markQuickTimerFired,
    cancelQuickTimer,
  };
}
