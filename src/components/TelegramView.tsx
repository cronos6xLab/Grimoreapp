import { useEffect, useState, type FormEvent } from 'react';
import {
  AlarmClock,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Radio,
  RefreshCw,
  Search,
  Send,
  Timer,
  Trash2,
  Unlink,
  Volume2,
} from 'lucide-react';
import type {
  NotificationLog,
  QuickTimerItem,
  TaskItem,
  TelegramServerStatus,
  UserProfile,
} from '../types/grimoire';
import {
  formatLiveCountdown,
  formatSpanishDateTime,
  formatTimeWithSeconds,
  validateTelegramBotToken,
  validateTelegramChatId,
} from '../utils/grimoireLogic';
import { telegramApiFetch } from '../utils/telegramApi';
import { GothicCornerFiligree } from './GothicArt';

export interface ArmedAlarmViewItem {
  id: string;
  kind: 'task' | 'timer';
  title: string;
  triggerAtMs: number;
  syncedOnServer: boolean;
  task?: TaskItem;
  timer?: QuickTimerItem;
}

interface TelegramViewProps {
  profile: UserProfile;
  serverStatus: TelegramServerStatus;
  liveStreamConnected?: boolean;
  statusError?: string | null;
  logs: NotificationLog[];
  armedAlarms: ArmedAlarmViewItem[];
  clockNowMs: number;
  pendingCount: number;
  onRefreshStatus: () => Promise<void>;
  onSavePreferences: (prefs: {
    telegramBotToken?: string;
    telegramChatId: string;
    reminderMinutesBefore: number;
    autoNotifyEnabled: boolean;
    soundAlertsEnabled?: boolean;
  }) => Promise<void> | void;
  onDisconnectBot: () => Promise<void>;
  onSendTestMessage: (chatId: string, botTokenOverride?: string) => Promise<void>;
  onSendDailyDigest: (chatId: string, botTokenOverride?: string) => Promise<void>;
  onStartQuickTimer: (label: string, durationSec: number) => void;
  onCancelQuickTimer: (timerId: string) => void;
  onSendTaskNow: (task: TaskItem) => Promise<void>;
}

interface DetectedChat {
  chatId: string;
  label: string;
  type: string;
}

type TelegramSection = 'configuracion' | 'alarmas' | 'historial';

const QUICK_TIMER_PRESETS = [
  { label: '10 s (prueba)', seconds: 10 },
  { label: '30 s', seconds: 30 },
  { label: '1 min', seconds: 60 },
  { label: '5 min', seconds: 300 },
  { label: '15 min', seconds: 900 },
  { label: '30 min', seconds: 1800 },
];

export function TelegramView({
  profile,
  serverStatus,
  liveStreamConnected = false,
  statusError,
  logs,
  armedAlarms,
  clockNowMs,
  pendingCount,
  onRefreshStatus,
  onSavePreferences,
  onDisconnectBot,
  onSendTestMessage,
  onSendDailyDigest,
  onStartQuickTimer,
  onCancelQuickTimer,
  onSendTaskNow,
}: TelegramViewProps) {
  const [activeSection, setActiveSection] = useState<TelegramSection>('configuracion');

  // Unified Bot Token + Chat ID + Alarm preferences state
  const [botTokenInput, setBotTokenInput] = useState(profile.telegramBotToken);
  const [cronPath, setCronPath] = useState<string>('');
  const [cronCopied, setCronCopied] = useState(false);
  const [cronTestMsg, setCronTestMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [testingCron, setTestingCron] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [chatIdInput, setChatIdInput] = useState(profile.telegramChatId);
  const [minutesBefore, setMinutesBefore] = useState(profile.reminderMinutesBefore);
  const [autoNotify, setAutoNotify] = useState(profile.autoNotifyEnabled);
  const [soundAlerts, setSoundAlerts] = useState(profile.soundAlertsEnabled);

  // Quick timer form state
  const [timerLabel, setTimerLabel] = useState('');
  const [timerMins, setTimerMins] = useState('1');
  const [timerSecs, setTimerSecs] = useState('0');
  const [timerFeedback, setTimerFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [detectedChats, setDetectedChats] = useState<DetectedChat[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    setBotTokenInput(profile.telegramBotToken);
    setChatIdInput(profile.telegramChatId);
    setMinutesBefore(profile.reminderMinutesBefore);
    setAutoNotify(profile.autoNotifyEnabled);
    setSoundAlerts(profile.soundAlertsEnabled);
  }, [
    profile.telegramBotToken,
    profile.telegramChatId,
    profile.reminderMinutesBefore,
    profile.autoNotifyEnabled,
    profile.soundAlertsEnabled,
  ]);

  async function handleSaveAll(e: FormEvent) {
    e.preventDefault();
    const cleanedToken = botTokenInput.trim().replace(/^bot(?=\d{5,16}:)/i, '');
    const cleanedChatId = chatIdInput.trim();

    if (cleanedToken) {
      const tokenErr = validateTelegramBotToken(cleanedToken);
      if (tokenErr) {
        setFeedback({ type: 'err', text: tokenErr });
        return;
      }
    }

    if (cleanedChatId) {
      const chatErr = validateTelegramChatId(cleanedChatId);
      if (chatErr) {
        setFeedback({ type: 'err', text: chatErr });
        return;
      }
    }

    setBusyAction('save-all');
    setFeedback(null);
    try {
      let connectedUsername: string | null = null;
      if (cleanedToken) {
        const result = await telegramApiFetch<{
          ok?: boolean;
          botUsername?: string;
          botFirstName?: string;
          error?: string;
        }>('/api/telegram/session-bot', {
          method: 'POST',
          body: { botToken: cleanedToken },
        });
        if (!result.ok || !result.data?.ok) {
          setFeedback({
            type: 'err',
            text:
              result.error ||
              result.data?.error ||
              'Telegram rechazó el token. Verifica el token obtenido en @BotFather.',
          });
          return;
        }
        connectedUsername = result.data.botUsername || result.data.botFirstName || 'TelegramBot';
      }

      await onSavePreferences({
        telegramBotToken: cleanedToken,
        telegramChatId: cleanedChatId,
        reminderMinutesBefore: minutesBefore,
        autoNotifyEnabled: autoNotify,
        soundAlertsEnabled: soundAlerts,
      });

      await onRefreshStatus();
      setFeedback({
        type: 'ok',
        text: connectedUsername
          ? `Bot @${connectedUsername} conectado y credenciales guardadas localmente en tu navegador.`
          : 'Preferencias y Chat ID guardados localmente correctamente.',
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnect() {
    setBusyAction('unlink-token');
    setFeedback(null);
    try {
      await onDisconnectBot();
      setBotTokenInput('');
      setDetectedChats([]);
      setFeedback({
        type: 'ok',
        text: 'Token eliminado de tu memoria local y desconectado del servidor.',
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDetectChat() {
    const cleanedToken = botTokenInput.trim().replace(/^bot(?=\d{5,16}:)/i, '');
    if (cleanedToken) {
      const tokenErr = validateTelegramBotToken(cleanedToken);
      if (tokenErr) {
        setFeedback({ type: 'err', text: tokenErr });
        return;
      }
    }

    setBusyAction('detect-chat');
    setFeedback(null);
    try {
      const result = await telegramApiFetch<{
        ok?: boolean;
        chats?: DetectedChat[];
        error?: string;
      }>('/api/telegram/detect-chat', {
        method: 'POST',
        body: cleanedToken ? { botToken: cleanedToken } : {},
      });
      if (!result.ok || !result.data?.ok) {
        setFeedback({
          type: 'err',
          text:
            result.error ||
            result.data?.error ||
            'No se pudieron detectar chats recientes. Revisa que tu token sea correcto.',
        });
        return;
      }
      const found = result.data.chats ?? [];
      setDetectedChats(found);
      if (found.length === 0) {
        setFeedback({
          type: 'err',
          text: 'No se encontraron mensajes recientes. Abre tu bot en Telegram, pulsa Iniciar (/start) y vuelve a detectar.',
        });
      } else {
        setChatIdInput(found[0].chatId);
        setFeedback({
          type: 'ok',
          text: `Chat detectado: "${found[0].label}" (${found[0].chatId}). Pulsa "Guardar y conectar bot" para fijarlo.`,
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestSend() {
    const cleanedToken = botTokenInput.trim().replace(/^bot(?=\d{5,16}:)/i, '');
    const targetChat = chatIdInput.trim();
    if (cleanedToken) {
      const tokenErr = validateTelegramBotToken(cleanedToken);
      if (tokenErr) {
        setFeedback({ type: 'err', text: tokenErr });
        return;
      }
    }
    if (targetChat) {
      const err = validateTelegramChatId(targetChat);
      if (err) {
        setFeedback({ type: 'err', text: err });
        return;
      }
    } else if (!serverStatus.hasDefaultChatId) {
      setFeedback({
        type: 'err',
        text: 'Ingresa tu Chat ID antes de enviar un mensaje de prueba.',
      });
      return;
    }

    setBusyAction('test-send');
    setFeedback(null);
    try {
      await onSendTestMessage(targetChat, cleanedToken || undefined);
      setFeedback({ type: 'ok', text: 'Mensaje de prueba enviado correctamente a Telegram.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al enviar el mensaje de prueba.',
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDigestSend() {
    const cleanedToken = botTokenInput.trim().replace(/^bot(?=\d{5,16}:)/i, '');
    const targetChat = chatIdInput.trim();
    if (targetChat) {
      const err = validateTelegramChatId(targetChat);
      if (err) {
        setFeedback({ type: 'err', text: err });
        return;
      }
    } else if (!serverStatus.hasDefaultChatId) {
      setFeedback({
        type: 'err',
        text: 'Ingresa tu Chat ID antes de enviar el resumen.',
      });
      return;
    }

    setBusyAction('digest-send');
    setFeedback(null);
    try {
      await onSendDailyDigest(targetChat, cleanedToken || undefined);
      setFeedback({ type: 'ok', text: 'Resumen de tareas pendientes enviado a Telegram.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al enviar el resumen.',
      });
    } finally {
      setBusyAction(null);
    }
  }

  function handleLaunchQuickTimer(e: FormEvent) {
    e.preventDefault();
    const mins = Math.max(0, Number.parseInt(timerMins || '0', 10) || 0);
    const secs = Math.max(0, Number.parseInt(timerSecs || '0', 10) || 0);
    const totalSec = mins * 60 + secs;
    if (totalSec < 5) {
      setTimerFeedback({
        type: 'err',
        text: 'El temporizador debe ser de al menos 5 segundos.',
      });
      return;
    }
    const label = timerLabel.trim() || `Temporizador (${mins > 0 ? `${mins}m ` : ''}${secs > 0 ? `${secs}s` : ''})`.trim();
    onStartQuickTimer(label, totalSec);
    setTimerLabel('');
    setTimerFeedback({
      type: 'ok',
      text: serverStatus.configured && (profile.telegramChatId || serverStatus.hasDefaultChatId)
        ? `Temporizador "${label}" armado. Enviará alerta a Telegram al llegar a 00:00.`
        : `Temporizador "${label}" iniciado en pantalla. Registra tu Token y Chat ID en Configuración para recibirlo en Telegram.`,
    });
  }

  function launchPresetTimer(seconds: number, labelSuffix: string) {
    const label = timerLabel.trim() || `Alarma rápida (${labelSuffix})`;
    onStartQuickTimer(label, seconds);
    setTimerLabel('');
    setTimerFeedback({
      type: 'ok',
      text: serverStatus.configured && (profile.telegramChatId || serverStatus.hasDefaultChatId)
        ? `Temporizador "${label}" armado. Alerta programada en Telegram al llegar a 00:00.`
        : `Temporizador "${label}" iniciado. Conecta tu bot y Chat ID en Configuración para recibir el aviso en Telegram.`,
    });
  }

  useEffect(() => {
    void telegramApiFetch<{ ok?: boolean; cronPath?: string }>('/api/telegram/cron-config', {
      method: 'POST',
      body: {},
    }).then((res) => {
      if (res.ok && res.data?.cronPath) {
        setCronPath(res.data.cronPath);
      }
    });
  }, []);

  const fullCronUrl =
    cronPath && typeof window !== 'undefined' ? `${window.location.origin}${cronPath}` : '';

  async function handleCopyCronUrl() {
    if (!fullCronUrl) return;
    try {
      await navigator.clipboard.writeText(fullCronUrl);
      setCronCopied(true);
      setTimeout(() => setCronCopied(false), 2500);
    } catch {
      setCronTestMsg({
        type: 'err',
        text: 'No se pudo copiar automáticamente. Selecciona la URL manualmente.',
      });
    }
  }

  async function handleTestCronPing() {
    if (!cronPath) return;
    setTestingCron(true);
    setCronTestMsg(null);
    try {
      const res = await telegramApiFetch<{
        ok?: boolean;
        dispatchedNow?: number;
        scheduledCount?: number;
        botConfigured?: boolean;
        error?: string;
      }>(cronPath, { method: 'GET' });
      if (!res.ok || !res.data?.ok) {
        setCronTestMsg({
          type: 'err',
          text: res.error || res.data?.error || 'No se pudo ejecutar el despertar automático.',
        });
      } else {
        setCronTestMsg({
          type: 'ok',
          text: `Despertar verificado: ${res.data.dispatchedNow ?? 0} enviadas ahora · ${res.data.scheduledCount ?? 0} en cola.`,
        });
        await onRefreshStatus();
      }
    } finally {
      setTestingCron(false);
    }
  }

  const tabs: { id: TelegramSection; label: string; shortLabel: string }[] = [
    { id: 'configuracion', label: 'Token y Chat ID', shortLabel: 'Token y Chat' },
    {
      id: 'alarmas',
      label: `Alarmas y temporizadores (${armedAlarms.length})`,
      shortLabel: `Alarmas (${armedAlarms.length})`,
    },
    { id: 'historial', label: `Historial (${logs.length})`, shortLabel: `Historial (${logs.length})` },
  ];

  const hasSavedToken = Boolean(profile.telegramBotToken.trim());

  return (
    <div className="space-y-5 max-w-4xl mx-auto">
      {/* Sub-navigation */}
      <div
        role="tablist"
        aria-label="Secciones de Telegram"
        className="grid grid-cols-3 sm:inline-flex sm:flex-nowrap items-center gap-1 bg-[#090C14] p-1 border border-[#6E5321]/65 w-full sm:w-auto"
      >
        {tabs.map((tab) => {
          const isActive = activeSection === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveSection(tab.id)}
              className={`px-2 sm:px-3.5 py-2 text-[11px] sm:text-xs font-gothic font-semibold uppercase tracking-normal sm:tracking-wider transition-colors cursor-pointer whitespace-nowrap text-center ${
                isActive
                  ? 'bg-[#8A1620] text-[#F7EFE0]'
                  : 'text-[#A99F8C] hover:text-[#EDE3CE]'
              }`}
            >
              <span className="sm:hidden">{tab.shortLabel}</span>
              <span className="hidden sm:inline">{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* SECTION 1: UNIFIED DIRECT TOKEN + CHAT ID + ALARM PREFERENCES */}
      {activeSection === 'configuracion' && (
        <div className="space-y-5">
          {/* Live Bot Status Summary Card */}
          <section
            aria-label="Estado actual del bot de Telegram"
            className="gothic-stone-panel relative border border-[#3B82C4]/65 p-5 sm:p-6 space-y-4"
          >
            <GothicCornerFiligree position="tl" tone="silver" />
            <GothicCornerFiligree position="tr" tone="silver" />

            <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#3B82C4]/25">
              <div>
                <h1 className="font-gothic text-lg sm:text-xl font-bold tracking-[0.08em] text-[#F2E6CE] uppercase">
                  Configuración Personal de Telegram
                </h1>
                <p className="mt-1 text-sm text-[#A99F8C]">
                  Registra tu token de <span className="font-mono text-[#D8ECFF]">@BotFather</span> y tu{' '}
                  <span className="font-mono text-[#E6C67A]">Chat ID</span> directamente aquí. Todo se guarda en memoria local de este navegador.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void onRefreshStatus()}
                aria-label="Actualizar estado del bot"
                className="p-2.5 border border-[#3B82C4]/50 bg-[#122847]/60 hover:bg-[#19365E] text-[#D8ECFF] cursor-pointer shrink-0"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 bg-[#0B0F1A] border border-[#3B82C4]/40 grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono text-xs">
              <div>
                <span className="block text-[#A99F8C] text-[11px] uppercase">Estado del bot</span>
                <span
                  className={
                    serverStatus.configured
                      ? 'mt-1 text-[#7CC8FF] font-semibold inline-flex items-center gap-1.5'
                      : 'mt-1 text-[#E6C67A] font-semibold block'
                  }
                >
                  {serverStatus.configured ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      @{serverStatus.botUsername || serverStatus.botFirstName}
                    </>
                  ) : (
                    'Sin conectar'
                  )}
                </span>
              </div>

              <div>
                <span className="block text-[#A99F8C] text-[11px] uppercase">Chat ID registrado</span>
                <span className="mt-1 block text-[#EDE3CE] font-semibold tabular-nums">
                  {profile.telegramChatId ||
                    (serverStatus.hasDefaultChatId ? serverStatus.defaultChatIdMasked : 'Pendiente')}
                </span>
              </div>

              <div>
                <span className="block text-[#A99F8C] text-[11px] uppercase">Alarmas en cola activa</span>
                <span className="mt-1 block tabular-nums text-[#7CC8FF] font-semibold">
                  {serverStatus.scheduledCount ?? 0} activa{(serverStatus.scheduledCount ?? 0) === 1 ? '' : 's'} en servidor
                </span>
              </div>
            </div>

            {statusError && (
              <div
                role="alert"
                className="p-3 bg-[#3A1118] border border-[#9E1B24] text-[#F8C6CB] text-xs font-mono"
              >
                {statusError}
              </div>
            )}
          </section>

          {/* Direct Registration Parchment Form */}
          <section
            aria-label="Registrar token del bot y Chat ID"
            className="aged-parchment relative border-2 border-[#C8A253]"
          >
            <GothicCornerFiligree position="tl" tone="crimson" />
            <GothicCornerFiligree position="tr" tone="crimson" />
            <GothicCornerFiligree position="bl" tone="crimson" />
            <GothicCornerFiligree position="br" tone="crimson" />

            <div className="px-5 py-3.5 bg-[#111521] border-b border-[#C8A253]/70 flex items-center justify-between gap-2">
              <h2 className="font-gothic text-sm font-bold tracking-[0.12em] text-[#F2E6CE] uppercase">
                Credenciales del Bot y Reglas de Alarma
              </h2>
              {(hasSavedToken || serverStatus.source === 'session') && (
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  disabled={busyAction === 'unlink-token'}
                  className="inline-flex items-center gap-1.5 text-xs font-mono text-[#F4B6BC] hover:underline cursor-pointer"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  Desconectar token
                </button>
              )}
            </div>

            <form onSubmit={handleSaveAll} className="p-5 sm:p-6 space-y-4">
              {feedback && (
                <div
                  role="status"
                  className={`p-3 text-xs font-mono border ${
                    feedback.type === 'ok'
                      ? 'bg-[#173A2B] border-[#2E7D5B] text-[#E6F8EE]'
                      : 'bg-[#7D141D] border-[#4A0B11] text-[#F7EFE0]'
                  }`}
                >
                  {feedback.text}
                </div>
              )}

              {/* Direct Bot Token Input */}
              <div>
                <label
                  htmlFor="telegram-bot-token"
                  className="block font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513] mb-1.5"
                >
                  1. Token del Bot (@BotFather)
                </label>
                <div className="flex gap-2">
                  <input
                    id="telegram-bot-token"
                    type={showToken ? 'text' : 'password'}
                    autoComplete="off"
                    value={botTokenInput}
                    onChange={(e) => setBotTokenInput(e.target.value)}
                    placeholder="123456789:AAHdqTcvCH1vGWJxf..."
                    className="flex-1 px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? 'Ocultar token del bot' : 'Mostrar token del bot'}
                    className="px-3 py-2 border border-[#7A5932] bg-[#D6C198] hover:bg-[#CBB385] text-[#23170F] cursor-pointer shrink-0"
                  >
                    {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <p className="mt-1 text-xs text-[#5B4024]">
                  Se guarda únicamente en tu navegador local y se sincroniza automáticamente con el servidor para disparar tus alarmas.
                </p>
              </div>

              {/* Direct Chat ID Input + Auto-Detect */}
              <div>
                <label
                  htmlFor="telegram-chat-id"
                  className="block font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513] mb-1.5"
                >
                  2. Tu Chat ID de Telegram
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="telegram-chat-id"
                    type="text"
                    value={chatIdInput}
                    onChange={(e) => setChatIdInput(e.target.value)}
                    placeholder="Ej. 512345678 o -1001234567890"
                    className="flex-1 px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                  />
                  <button
                    type="button"
                    onClick={() => void handleDetectChat()}
                    disabled={busyAction === 'detect-chat'}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-mono font-semibold border border-[#7A5932] bg-[#D6C198] hover:bg-[#CBB385] text-[#23170F] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {busyAction === 'detect-chat' ? 'Buscando...' : 'Detectar Chat ID'}
                  </button>
                </div>
                <p className="mt-1 text-xs text-[#5B4024]">
                  Envía <span className="font-mono font-semibold">/start</span> a tu bot en Telegram y pulsa «Detectar Chat ID», o escríbelo manualmente.
                </p>
              </div>

              {detectedChats.length > 0 && (
                <div className="space-y-1.5">
                  <span className="block text-xs font-mono text-[#5B4024]">
                    Chats detectados recientemente:
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {detectedChats.map((c) => (
                      <button
                        key={c.chatId}
                        type="button"
                        onClick={() => setChatIdInput(c.chatId)}
                        className="px-2.5 py-1 text-xs font-mono border border-[#7A5932] bg-[#F5ECD7] hover:bg-[#E7D5AE] text-[#1F150E] cursor-pointer"
                      >
                        {c.label} ({c.chatId})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Alarm timing and toggles */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end pt-2 border-t border-[#7A5932]/30">
                <div>
                  <label
                    htmlFor="reminder-minutes-select"
                    className="block font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513] mb-1.5"
                  >
                    Anticipación por defecto
                  </label>
                  <select
                    id="reminder-minutes-select"
                    value={minutesBefore}
                    onChange={(e) => setMinutesBefore(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] text-base focus:outline-none focus:border-[#8A1620]"
                  >
                    <option value={0}>A la hora exacta (tipo alarma)</option>
                    <option value={5}>5 minutos antes</option>
                    <option value={15}>15 minutos antes</option>
                    <option value={30}>30 minutos antes</option>
                    <option value={60}>1 hora antes</option>
                    <option value={120}>2 horas antes</option>
                  </select>
                </div>

                <div className="space-y-2">
                  <label className="flex items-center gap-2.5 py-2 px-3 bg-[#D8C59E]/80 border border-[#8E6C42]/60 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoNotify}
                      onChange={(e) => setAutoNotify(e.target.checked)}
                      className="w-4 h-4 accent-[#8A1620]"
                    />
                    <span className="text-sm font-semibold text-[#23170F]">
                      Alarmas y temporizadores activos
                    </span>
                  </label>

                  <label className="flex items-center gap-2.5 py-2 px-3 bg-[#D8C59E]/80 border border-[#8E6C42]/60 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={soundAlerts}
                      onChange={(e) => setSoundAlerts(e.target.checked)}
                      className="w-4 h-4 accent-[#8A1620]"
                    />
                    <Volume2 className="w-3.5 h-3.5 text-[#5B4024]" />
                    <span className="text-sm font-semibold text-[#23170F]">
                      Campana sonora en la app
                    </span>
                  </label>
                </div>
              </div>

              <div className="pt-2 flex flex-wrap gap-2.5">
                <button
                  type="submit"
                  disabled={busyAction === 'save-all'}
                  className="flex-1 min-w-[180px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-gothic font-bold uppercase tracking-wider border border-[#C8A253] bg-[#8A1620] hover:bg-[#A61C28] text-[#F7EFE0] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  {busyAction === 'save-all' ? 'Conectando...' : 'Guardar y conectar bot'}
                </button>

                <button
                  type="button"
                  onClick={() => void handleTestSend()}
                  disabled={busyAction === 'test-send'}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-mono font-semibold border border-[#1B3B66] bg-[#122847] hover:bg-[#1B3B66] text-[#D8ECFF] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  {busyAction === 'test-send' ? 'Enviando...' : 'Probar envío'}
                </button>

                <button
                  type="button"
                  onClick={() => void handleDigestSend()}
                  disabled={busyAction === 'digest-send' || pendingCount === 0}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-mono font-semibold border border-[#7A5932] bg-[#F5ECD7] hover:bg-[#E7D5AE] text-[#23170F] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Bell className="w-3.5 h-3.5" />
                  Enviar resumen ({pendingCount})
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* SECTION 2: LIVE ALARM & COUNTDOWN TIMER PANEL */}
      {activeSection === 'alarmas' && (
        <div className="space-y-5">
          {/* Quick Countdown Timer Launcher */}
          <section
            aria-label="Lanzar temporizador rápido a Telegram"
            className="aged-parchment relative border-2 border-[#C8A253]"
          >
            <GothicCornerFiligree position="tl" tone="crimson" />
            <GothicCornerFiligree position="tr" tone="crimson" />
            <GothicCornerFiligree position="bl" tone="crimson" />
            <GothicCornerFiligree position="br" tone="crimson" />

            <div className="px-5 py-3.5 bg-[#111521] border-b border-[#C8A253]/70 flex items-center justify-between gap-2">
              <h2 className="inline-flex items-center gap-2 font-gothic text-sm font-bold tracking-[0.12em] text-[#F2E6CE] uppercase">
                <Timer className="w-4 h-4 text-[#E6C67A]" />
                Temporizador Rápido con Alerta a Telegram
              </h2>
            </div>

            <form onSubmit={handleLaunchQuickTimer} className="p-5 sm:p-6 space-y-4">
              {timerFeedback && (
                <div
                  role="status"
                  className={`p-3 text-xs font-mono border ${
                    timerFeedback.type === 'ok'
                      ? 'bg-[#173A2B] border-[#2E7D5B] text-[#E6F8EE]'
                      : 'bg-[#7D141D] border-[#4A0B11] text-[#F7EFE0]'
                  }`}
                >
                  {timerFeedback.text}
                </div>
              )}

              <p className="text-sm text-[#3A2513]">
                Inicia una cuenta regresiva al instante (incluso de 10 segundos para verificar el flujo real del bot). Al llegar a <strong className="font-mono">00:00</strong>, el bot enviará la alerta a tu Telegram.
              </p>

              <div className="flex flex-wrap gap-2">
                {QUICK_TIMER_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => launchPresetTimer(preset.seconds, preset.label)}
                    className="px-3 py-1.5 text-xs font-mono font-semibold border border-[#7A5932] bg-[#F5ECD7] hover:bg-[#E7D5AE] text-[#1F150E] cursor-pointer"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                <div className="sm:col-span-6">
                  <label
                    htmlFor="quick-timer-label"
                    className="block font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513] mb-1"
                  >
                    Etiqueta de la alarma
                  </label>
                  <input
                    id="quick-timer-label"
                    type="text"
                    value={timerLabel}
                    onChange={(e) => setTimerLabel(e.target.value)}
                    maxLength={80}
                    placeholder="Ej. Revisar correo, Descanso Pomodoro..."
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label
                    htmlFor="quick-timer-mins"
                    className="block font-mono text-[11px] font-semibold uppercase text-[#3A2513] mb-1"
                  >
                    Min
                  </label>
                  <input
                    id="quick-timer-mins"
                    type="number"
                    min={0}
                    max={1440}
                    value={timerMins}
                    onChange={(e) => setTimerMins(e.target.value)}
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label
                    htmlFor="quick-timer-secs"
                    className="block font-mono text-[11px] font-semibold uppercase text-[#3A2513] mb-1"
                  >
                    Seg
                  </label>
                  <input
                    id="quick-timer-secs"
                    type="number"
                    min={0}
                    max={59}
                    value={timerSecs}
                    onChange={(e) => setTimerSecs(e.target.value)}
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <button
                    type="submit"
                    className="w-full px-3 py-2.5 text-xs font-gothic font-bold uppercase tracking-wider border border-[#C8A253] bg-[#8A1620] hover:bg-[#A61C28] text-[#F7EFE0] cursor-pointer whitespace-nowrap"
                  >
                    Iniciar
                  </button>
                </div>
              </div>
            </form>
          </section>

          {/* Active Armed Alarms & Countdown List */}
          <section
            aria-label="Alarmas y temporizadores programados"
            className="gothic-stone-panel relative border border-[#6E5321]/75 p-5 sm:p-6 space-y-4"
          >
            <GothicCornerFiligree position="tl" tone="gold" />
            <GothicCornerFiligree position="tr" tone="gold" />

            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#C8A253]/25">
              <h3 className="inline-flex items-center gap-2 font-gothic text-base font-bold tracking-[0.1em] text-[#F2E6CE] uppercase">
                <AlarmClock className="w-4 h-4 text-[#E6C67A]" />
                Reloj de Alarmas Activas
              </h3>
              <div className="flex items-center gap-3 font-mono tabular-nums text-xs">
                {liveStreamConnected && (
                  <span className="inline-flex items-center gap-1.5 text-[#7CC8FF]">
                    <Radio className="w-3.5 h-3.5" />
                    Enlace vivo activo
                  </span>
                )}
                <span className="text-[#A99F8C]">
                  {armedAlarms.length} armada{armedAlarms.length === 1 ? '' : 's'}
                </span>
              </div>
            </div>

            {armedAlarms.length === 0 ? (
              <p className="text-sm text-[#A99F8C]">
                No hay alarmas ni temporizadores activos en este momento. Inicia un temporizador arriba o crea una tarea con fecha y hora.
              </p>
            ) : (
              <div className="space-y-2.5" data-testid="armed-alarms-list">
                {armedAlarms.map((item) => {
                  const countdown = formatLiveCountdown(item.triggerAtMs, clockNowMs);
                  const isImminent = item.triggerAtMs - clockNowMs <= 60_000;

                  return (
                    <div
                      key={item.id}
                      className="p-3.5 bg-[#0C101A] border border-[#313B52] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-2 text-[11px] font-mono">
                          <span
                            className={
                              item.kind === 'timer'
                                ? 'text-[#7CC8FF] font-semibold uppercase'
                                : 'text-[#E6C67A] font-semibold uppercase'
                            }
                          >
                            {item.kind === 'timer' ? 'Temporizador' : 'Alarma de tarea'}
                          </span>
                          <span aria-hidden="true" className="text-[#565E70]">·</span>
                          <span className="text-[#A99F8C] tabular-nums">
                            Dispara a las {formatTimeWithSeconds(item.triggerAtMs)}
                          </span>
                          <span aria-hidden="true" className="text-[#565E70]">·</span>
                          <span
                            className={
                              item.syncedOnServer ? 'text-[#7CC8FF]' : 'text-[#E6C67A]'
                            }
                          >
                            {item.syncedOnServer
                              ? 'Listo en bot'
                              : serverStatus.configured
                                ? 'Sincronizando...'
                                : 'Bot sin conectar'}
                          </span>
                        </div>
                        <div className="font-gothic text-sm sm:text-base font-semibold text-[#F2E6CE] truncate">
                          {item.title}
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                        <span
                          className={`font-mono tabular-nums text-lg font-bold tracking-wider px-2.5 py-1 border ${
                            isImminent
                              ? 'border-[#C82333] bg-[#361017] text-[#F8C6CB]'
                              : 'border-[#6E5321]/70 bg-[#121826] text-[#E6C67A]'
                          }`}
                        >
                          {countdown}
                        </span>

                        {item.kind === 'timer' ? (
                          <button
                            type="button"
                            onClick={() => onCancelQuickTimer(item.id)}
                            aria-label={`Cancelar temporizador ${item.title}`}
                            className="p-2 border border-[#7D141D] bg-[#1E1015] hover:bg-[#3A141D] text-[#F4B6BC] cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        ) : item.task ? (
                          <button
                            type="button"
                            onClick={() => void onSendTaskNow(item.task!)}
                            aria-label={`Enviar ahora alarma de ${item.title}`}
                            className="p-2 border border-[#3B82C4]/60 bg-[#122847] hover:bg-[#1B3B66] text-[#D8ECFF] cursor-pointer"
                          >
                            <Send className="w-4 h-4" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Closed-App Background Delivery Card (External 1-Min Cron Wake-Up) */}
          <section
            aria-label="Envío automático con la app cerrada"
            className="gothic-stone-panel relative border border-[#3B82C4]/60 p-5 sm:p-6 space-y-3.5"
          >
            <GothicCornerFiligree position="tl" tone="silver" />
            <GothicCornerFiligree position="tr" tone="silver" />

            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#3B82C4]/25">
              <h3 className="inline-flex items-center gap-2 font-gothic text-sm sm:text-base font-bold tracking-[0.08em] text-[#F2E6CE] uppercase">
                <Radio className="w-4 h-4 text-[#7CC8FF]" />
                Envío con la app cerrada (Cron automático)
              </h3>
              {serverStatus.lastCronPingAt && (
                <span className="text-[11px] font-mono text-[#7CC8FF]">
                  Último pulso: {formatSpanishDateTime(serverStatus.lastCronPingAt)}
                </span>
              )}
            </div>

            <p className="text-xs sm:text-sm text-[#C7BDA9] leading-relaxed">
              Mientras mantengas la pestaña abierta (incluso en segundo plano), el enlace vivo despierta al servidor al instante. Si cierras el navegador o bloqueas el celular, el servidor en la nube se suspende; para recibir alertas puntuales incluso con la app cerrada, pega esta URL personal en un servicio gratuito como <strong className="text-[#F2E6CE]">cron-job.org</strong> cada <strong className="text-[#E6C67A]">1 minuto</strong>:
            </p>

            {cronTestMsg && (
              <div
                role="status"
                className={`p-2.5 text-xs font-mono border ${
                  cronTestMsg.type === 'ok'
                    ? 'bg-[#102536] border-[#3B82C4] text-[#D8ECFF]'
                    : 'bg-[#3A1118] border-[#9E1B24] text-[#F8C6CB]'
                }`}
              >
                {cronTestMsg.text}
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                readOnly
                aria-label="URL de despertar automático por Cron"
                value={fullCronUrl || 'Generando URL de despertar...'}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 px-3 py-2 bg-[#090C14] border border-[#313B52] text-[#D8ECFF] font-mono text-xs focus:outline-none focus:border-[#7CC8FF]"
              />
              <button
                type="button"
                onClick={() => void handleCopyCronUrl()}
                disabled={!fullCronUrl}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-mono font-semibold border border-[#C8A253] bg-[#1A2233] hover:bg-[#243047] text-[#F2E6CE] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {cronCopied ? <Check className="w-3.5 h-3.5 text-[#7CC8FF]" /> : <Copy className="w-3.5 h-3.5" />}
                {cronCopied ? 'Copiada' : 'Copiar URL'}
              </button>
              <button
                type="button"
                onClick={() => void handleTestCronPing()}
                disabled={!cronPath || testingCron}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-mono font-semibold border border-[#3B82C4] bg-[#122847] hover:bg-[#1B3B66] text-[#D8ECFF] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testingCron ? 'animate-spin' : ''}`} />
                {testingCron ? 'Probando...' : 'Probar despertar'}
              </button>
            </div>
          </section>
        </div>
      )}

      {/* SECTION 3: DELIVERY HISTORY */}
      {activeSection === 'historial' && (
        <section
          aria-label="Historial de notificaciones enviadas"
          className="gothic-stone-panel relative border border-[#6E5321]/75 p-5 sm:p-6"
        >
          <GothicCornerFiligree position="tl" tone="gold" />
          <GothicCornerFiligree position="tr" tone="gold" />
          <GothicCornerFiligree position="bl" tone="gold" />
          <GothicCornerFiligree position="br" tone="gold" />

          <div className="flex items-center justify-between gap-4 pb-3 border-b border-[#C8A253]/25">
            <h3 className="font-gothic text-base font-bold tracking-[0.1em] text-[#F2E6CE] uppercase">
              Registro de Envíos por Telegram
            </h3>
            <span className="font-mono tabular-nums text-xs text-[#A99F8C]">
              {logs.length} evento{logs.length === 1 ? '' : 's'}
            </span>
          </div>

          {logs.length === 0 ? (
            <p className="mt-4 text-sm text-[#A99F8C]">
              Todavía no se han enviado alertas por Telegram. Cuando envíes una prueba o se cumpla una alarma/temporizador, aparecerá aquí con su hora y resultado.
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#C8A253]/20 text-[11px] font-mono uppercase tracking-wider text-[#A99F8C]">
                    <th className="py-2 pr-4">Fecha</th>
                    <th className="py-2 pr-4">Tarea / Alarma</th>
                    <th className="py-2 pr-4">Estado</th>
                    <th className="py-2">Detalle</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#C8A253]/12 text-sm">
                  {logs.map((entry) => (
                    <tr key={entry.id} className="hover:bg-[#192030]/60">
                      <td className="py-2.5 pr-4 font-mono tabular-nums text-xs text-[#A99F8C] whitespace-nowrap">
                        {formatSpanishDateTime(entry.createdAt)}
                      </td>
                      <td className="py-2.5 pr-4 text-[#EDE3CE] font-medium">
                        {entry.taskTitle}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-xs whitespace-nowrap">
                        <span
                          className={
                            entry.deliveryStatus === 'enviada'
                              ? 'text-[#7CC8FF] font-semibold'
                              : 'text-[#F05A66] font-semibold'
                          }
                        >
                          {entry.deliveryStatus === 'enviada' ? 'Enviada' : 'Error'}
                        </span>
                      </td>
                      <td className="py-2.5 text-xs font-mono text-[#A99F8C]">
                        {entry.detail}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
