import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import {
  AlarmClock,
  Image as ImageIcon,
  Link2,
  Plus,
  Timer,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ReminderMode,
  TaskCategory,
  TaskImage,
  TaskItem,
  TaskLink,
  TaskPriority,
} from '../types/grimoire';
import {
  BLUEPRINT_LIMITS,
  generateSafeId,
  isSafeImageSource,
  normalizeHttpUrl,
  validateTaskInput,
  validateTaskLinkInput,
} from '../utils/grimoireLogic';
import {
  deleteVaultImage,
  formatBytesCompact,
  isIdbImageUrl,
  processAndStoreImageFile,
} from '../utils/localImageVault';
import { GothicCornerFiligree } from './GothicArt';
import { VaultImage } from './VaultImage';

interface TaskModalProps {
  isOpen: boolean;
  editingTask: TaskItem | null;
  categories: TaskCategory[];
  defaultCategoryId?: string;
  initialDateKey?: string | null;
  defaultReminderMinutes?: number;
  onClose: () => void;
  onSave: (payload: {
    id?: string;
    title: string;
    notes: string;
    categoryId: string;
    priority: TaskPriority;
    dueAt: string;
    reminderEnabled: boolean;
    reminderOffsetMinutes?: number;
    reminderMode?: ReminderMode;
    links: TaskLink[];
    images: TaskImage[];
  }) => Promise<void> | void;
}

function toDatetimeLocalValue(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

const TIMER_PRESETS = [
  { label: '+1 min', seconds: 60 },
  { label: '+5 min', seconds: 300 },
  { label: '+15 min', seconds: 900 },
  { label: '+30 min', seconds: 1800 },
  { label: '+1 hora', seconds: 3600 },
];

export function TaskModal({
  isOpen,
  editingTask,
  categories,
  defaultCategoryId,
  initialDateKey,
  defaultReminderMinutes = 0,
  onClose,
  onSave,
}: TaskModalProps) {
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('media');
  const [reminderMode, setReminderMode] = useState<ReminderMode>('alarma');
  const [dueLocal, setDueLocal] = useState('');
  const [timerMinutes, setTimerMinutes] = useState('5');
  const [timerSeconds, setTimerSeconds] = useState('0');
  const [reminderOffset, setReminderOffset] = useState<number>(defaultReminderMinutes);
  const [reminderEnabled, setReminderEnabled] = useState(true);

  const [links, setLinks] = useState<TaskLink[]>([]);
  const [linkTitleInput, setLinkTitleInput] = useState('');
  const [linkUrlInput, setLinkUrlInput] = useState('');

  const [images, setImages] = useState<TaskImage[]>([]);
  const [imageUrlInput, setImageUrlInput] = useState('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Track newly uploaded IndexedDB URLs so canceling cleans them up cleanly
  const stagedVaultUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    if (!isOpen) return;
    stagedVaultUrlsRef.current = [];
    if (editingTask) {
      setTitle(editingTask.title);
      setNotes(editingTask.notes);
      setCategoryId(editingTask.categoryId);
      setPriority(editingTask.priority);
      setReminderMode(editingTask.reminderMode ?? 'alarma');
      setDueLocal(toDatetimeLocalValue(editingTask.dueAt));
      setReminderOffset(
        typeof editingTask.reminderOffsetMinutes === 'number'
          ? editingTask.reminderOffsetMinutes
          : defaultReminderMinutes
      );
      setReminderEnabled(editingTask.reminderEnabled);
      setLinks(Array.isArray(editingTask.links) ? editingTask.links : []);
      setImages(Array.isArray(editingTask.images) ? editingTask.images : []);
    } else {
      setTitle('');
      setNotes('');
      const initialCat =
        (defaultCategoryId && defaultCategoryId !== 'todas' ? defaultCategoryId : '') ||
        categories[0]?.id ||
        '';
      setCategoryId(initialCat);
      setPriority('media');
      setReminderMode('alarma');
      setReminderOffset(defaultReminderMinutes);
      setTimerMinutes('5');
      setTimerSeconds('0');
      if (initialDateKey) {
        setDueLocal(`${initialDateKey}T09:00`);
        setReminderEnabled(true);
      } else {
        const soon = new Date(Date.now() + 2 * 3600_000);
        setDueLocal(toDatetimeLocalValue(soon.toISOString()));
        setReminderEnabled(true);
      }
      setLinks([]);
      setImages([]);
    }
    setLinkTitleInput('');
    setLinkUrlInput('');
    setImageUrlInput('');
    setIsDraggingOver(false);
    setError(null);
  }, [isOpen, editingTask, categories, defaultCategoryId, initialDateKey, defaultReminderMinutes]);

  if (!isOpen) return null;

  function handleCancelClose() {
    for (const url of stagedVaultUrlsRef.current) {
      void deleteVaultImage(url);
    }
    stagedVaultUrlsRef.current = [];
    onClose();
  }

  function handleDueChange(nextVal: string) {
    setDueLocal(nextVal);
    if (nextVal.trim()) {
      setReminderEnabled(true);
    }
  }

  function applyTimerPreset(seconds: number) {
    setReminderMode('temporizador');
    setTimerMinutes(String(Math.floor(seconds / 60)));
    setTimerSeconds(String(seconds % 60));
    setReminderOffset(0);
    setReminderEnabled(true);
  }

  function handleAddLink() {
    if (links.length >= BLUEPRINT_LIMITS.MAX_LINKS) {
      setError(`Puedes guardar un máximo de ${BLUEPRINT_LIMITS.MAX_LINKS} enlaces por tarea.`);
      return;
    }
    const validationErr = validateTaskLinkInput(linkUrlInput, linkTitleInput);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    const normalizedUrl = normalizeHttpUrl(linkUrlInput);
    const derivedTitle =
      linkTitleInput.trim() ||
      normalizedUrl.replace(/^https?:\/\/(www\.)?/i, '').slice(0, 48);

    setLinks((prev) => [
      ...prev,
      {
        id: generateSafeId('lnk'),
        title: derivedTitle,
        url: normalizedUrl,
      },
    ]);
    setLinkTitleInput('');
    setLinkUrlInput('');
    setError(null);
  }

  function handleRemoveLink(id: string) {
    setLinks((prev) => prev.filter((item) => item.id !== id));
  }

  function handleAddImageUrl() {
    if (images.length >= BLUEPRINT_LIMITS.MAX_IMAGES) {
      setError(`Puedes adjuntar un máximo de ${BLUEPRINT_LIMITS.MAX_IMAGES} imágenes por tarea.`);
      return;
    }
    const normalized = normalizeHttpUrl(imageUrlInput);
    if (!isSafeImageSource(normalized)) {
      setError('Ingresa una URL de imagen válida que comience con https:// o http://.');
      return;
    }
    setImages((prev) => [
      ...prev,
      {
        id: generateSafeId('img'),
        name: `Imagen ${prev.length + 1}`,
        url: normalized,
      },
    ]);
    setImageUrlInput('');
    setError(null);
  }

  async function ingestImageFiles(files: FileList | File[]) {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    const remainingSlots = BLUEPRINT_LIMITS.MAX_IMAGES - images.length;
    if (remainingSlots <= 0) {
      setError(`Puedes adjuntar un máximo de ${BLUEPRINT_LIMITS.MAX_IMAGES} imágenes por tarea.`);
      return;
    }

    setUploadingImage(true);
    setError(null);
    const added: TaskImage[] = [];
    let lastErr: string | null = null;

    try {
      for (const file of fileArray.slice(0, remainingSlots)) {
        try {
          const stored = await processAndStoreImageFile(file);
          if (isIdbImageUrl(stored.url)) {
            stagedVaultUrlsRef.current.push(stored.url);
          }
          added.push(stored);
        } catch (err) {
          lastErr = err instanceof Error ? err.message : 'No se pudo guardar la imagen.';
        }
      }

      if (added.length > 0) {
        setImages((prev) => [...prev, ...added]);
      }
      if (lastErr) {
        setError(lastErr);
      }
    } finally {
      setUploadingImage(false);
    }
  }

  async function handleFileUpload(e: ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (selected.length > 0) {
      await ingestImageFiles(selected);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDraggingOver(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void ingestImageFiles(e.dataTransfer.files);
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLFormElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedImages.push(file);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void ingestImageFiles(pastedImages);
    }
  }

  function handleRemoveImage(img: TaskImage) {
    setImages((prev) => prev.filter((item) => item.id !== img.id));
    if (stagedVaultUrlsRef.current.includes(img.url)) {
      stagedVaultUrlsRef.current = stagedVaultUrlsRef.current.filter((u) => u !== img.url);
      void deleteVaultImage(img.url);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();

    let finalLinks = links;
    if (linkUrlInput.trim()) {
      const linkErr = validateTaskLinkInput(linkUrlInput, linkTitleInput);
      if (linkErr) {
        setError(linkErr);
        return;
      }
      if (finalLinks.length < BLUEPRINT_LIMITS.MAX_LINKS) {
        const normalizedUrl = normalizeHttpUrl(linkUrlInput);
        finalLinks = [
          ...finalLinks,
          {
            id: generateSafeId('lnk'),
            title:
              linkTitleInput.trim() ||
              normalizedUrl.replace(/^https?:\/\/(www\.)?/i, '').slice(0, 48),
            url: normalizedUrl,
          },
        ];
      }
    }

    let finalImages = images;
    if (imageUrlInput.trim()) {
      if (finalImages.length >= BLUEPRINT_LIMITS.MAX_IMAGES) {
        setError(`Puedes adjuntar un máximo de ${BLUEPRINT_LIMITS.MAX_IMAGES} imágenes por tarea.`);
        return;
      }
      const normalizedImageUrl = normalizeHttpUrl(imageUrlInput);
      if (!isSafeImageSource(normalizedImageUrl)) {
        setError('Ingresa una URL de imagen válida que comience con https:// o http://.');
        return;
      }
      finalImages = [
        ...finalImages,
        {
          id: generateSafeId('img'),
          name: `Imagen ${finalImages.length + 1}`,
          url: normalizedImageUrl,
        },
      ];
    }

    let dueAtIso = '';
    let resolvedOffset = reminderOffset;

    if (reminderMode === 'temporizador') {
      const mins = Math.max(0, Number.parseInt(timerMinutes || '0', 10) || 0);
      const secs = Math.max(0, Number.parseInt(timerSeconds || '0', 10) || 0);
      const totalSeconds = mins * 60 + secs;
      if (totalSeconds < 5) {
        setError('El temporizador debe ser de al menos 5 segundos.');
        return;
      }
      dueAtIso = new Date(Date.now() + totalSeconds * 1000).toISOString();
      resolvedOffset = 0;
    } else {
      dueAtIso = dueLocal ? new Date(dueLocal).toISOString() : '';
    }

    const validationError = validateTaskInput({
      title,
      notes,
      categoryId,
      dueAt: dueAtIso,
    });
    if (validationError) {
      setError(validationError);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await onSave({
        id: editingTask?.id,
        title: title.trim(),
        notes: notes.trim(),
        categoryId,
        priority,
        dueAt: dueAtIso,
        reminderEnabled: Boolean(dueAtIso) ? reminderEnabled : false,
        reminderOffsetMinutes: resolvedOffset,
        reminderMode,
        links: finalLinks,
        images: finalImages,
      });
      // Saved successfully — keep uploaded images in IndexedDB
      stagedVaultUrlsRef.current = [];
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la tarea.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-[2px] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="task-modal-title"
    >
      <div className="relative w-full max-w-2xl aged-parchment border-2 border-[#C8A253] animate-unfurl my-auto max-h-[92vh] flex flex-col">
        <GothicCornerFiligree position="tl" tone="crimson" />
        <GothicCornerFiligree position="tr" tone="crimson" />
        <GothicCornerFiligree position="bl" tone="crimson" />
        <GothicCornerFiligree position="br" tone="crimson" />

        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-[#111521] border-b border-[#C8A253]/70 shrink-0">
          <h2
            id="task-modal-title"
            className="font-gothic text-base sm:text-lg font-bold tracking-[0.12em] text-[#F2E6CE] uppercase"
          >
            {editingTask ? 'Editar tarea' : 'Nueva tarea'}
          </h2>
          <button
            type="button"
            onClick={handleCancelClose}
            aria-label="Cerrar formulario de tarea"
            className="p-2.5 text-[#A99F8C] hover:text-[#F2E6CE] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#E6C67A]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} onPaste={handlePaste} className="p-5 sm:p-6 space-y-4 overflow-y-auto">
          {error && (
            <div
              role="alert"
              className="p-3 bg-[#7D141D] text-[#F7EFE0] text-sm font-mono border border-[#4A0B11]"
            >
              {error}
            </div>
          )}

          <div>
            <label
              htmlFor="task-title-input"
              className="block font-gothic text-xs font-bold tracking-wider uppercase text-[#3A2513] mb-1.5"
            >
              Título de la tarea *
            </label>
            <input
              id="task-title-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={BLUEPRINT_LIMITS.TASK_TITLE_MAX}
              placeholder="Ej. Revisar enlace de proyecto o tomar descanso"
              className="w-full px-3.5 py-2.5 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="task-category-select"
                className="block font-gothic text-xs font-bold tracking-wider uppercase text-[#3A2513] mb-1.5"
              >
                Categoría *
              </label>
              <select
                id="task-category-select"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full px-3 py-2.5 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] text-base focus:outline-none focus:border-[#8A1620]"
              >
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="task-priority-select"
                className="block font-gothic text-xs font-bold tracking-wider uppercase text-[#3A2513] mb-1.5"
              >
                Prioridad
              </label>
              <select
                id="task-priority-select"
                value={priority}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="w-full px-3 py-2.5 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] text-base focus:outline-none focus:border-[#8A1620]"
              >
                <option value="baja">Baja (+35 EXP)</option>
                <option value="media">Media (+65 EXP)</option>
                <option value="alta">Alta (+110 EXP)</option>
                <option value="critica">Crítica (+180 EXP)</option>
              </select>
            </div>
          </div>

          {/* Alarm vs Quick Countdown Timer Mode */}
          <div className="p-3.5 bg-[#D8C59E]/75 border border-[#8E6C42]/75 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513]">
                Tipo de recordatorio en Telegram
              </span>
              <div className="inline-flex bg-[#151B28] p-0.5 border border-[#6E5321]">
                <button
                  type="button"
                  onClick={() => setReminderMode('alarma')}
                  aria-pressed={reminderMode === 'alarma'}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono cursor-pointer transition-colors ${
                    reminderMode === 'alarma'
                      ? 'bg-[#8A1620] text-[#F7EFE0] font-semibold'
                      : 'text-[#A99F8C] hover:text-[#EDE3CE]'
                  }`}
                >
                  <AlarmClock className="w-3.5 h-3.5" />
                  Alarma
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReminderMode('temporizador');
                    setReminderOffset(0);
                    setReminderEnabled(true);
                  }}
                  aria-pressed={reminderMode === 'temporizador'}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono cursor-pointer transition-colors ${
                    reminderMode === 'temporizador'
                      ? 'bg-[#8A1620] text-[#F7EFE0] font-semibold'
                      : 'text-[#A99F8C] hover:text-[#EDE3CE]'
                  }`}
                >
                  <Timer className="w-3.5 h-3.5" />
                  Temporizador
                </button>
              </div>
            </div>

            {reminderMode === 'alarma' ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="task-due-input"
                    className="block font-mono text-[11px] font-semibold uppercase tracking-wider text-[#4A3219] mb-1"
                  >
                    Fecha y hora exacta
                  </label>
                  <input
                    id="task-due-input"
                    type="datetime-local"
                    value={dueLocal}
                    onChange={(e) => handleDueChange(e.target.value)}
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="task-offset-select"
                    className="block font-mono text-[11px] font-semibold uppercase tracking-wider text-[#4A3219] mb-1"
                  >
                    Cuándo enviar la alerta
                  </label>
                  <select
                    id="task-offset-select"
                    value={reminderOffset}
                    onChange={(e) => setReminderOffset(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] text-base focus:outline-none focus:border-[#8A1620]"
                  >
                    <option value={0}>A la hora exacta (alarma)</option>
                    <option value={5}>5 minutos antes</option>
                    <option value={15}>15 minutos antes</option>
                    <option value={30}>30 minutos antes</option>
                    <option value={60}>1 hora antes</option>
                    <option value={120}>2 horas antes</option>
                  </select>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {TIMER_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => applyTimerPreset(preset.seconds)}
                      className="px-2.5 py-1 text-xs font-mono font-semibold border border-[#7A5932] bg-[#F5ECD7] hover:bg-[#E7D5AE] text-[#1F150E] cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="task-timer-mins"
                      className="block font-mono text-[11px] font-semibold uppercase text-[#4A3219] mb-1"
                    >
                      Minutos
                    </label>
                    <input
                      id="task-timer-mins"
                      type="number"
                      min={0}
                      max={1440}
                      value={timerMinutes}
                      onChange={(e) => setTimerMinutes(e.target.value)}
                      className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="task-timer-secs"
                      className="block font-mono text-[11px] font-semibold uppercase text-[#4A3219] mb-1"
                    >
                      Segundos
                    </label>
                    <input
                      id="task-timer-secs"
                      type="number"
                      min={0}
                      max={59}
                      value={timerSeconds}
                      onChange={(e) => setTimerSeconds(e.target.value)}
                      className="w-full px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] font-mono text-base focus:outline-none focus:border-[#8A1620]"
                    />
                  </div>
                </div>
              </div>
            )}

            <label className="flex items-center gap-2.5 pt-1 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reminderEnabled}
                onChange={(e) => setReminderEnabled(e.target.checked)}
                className="w-4 h-4 accent-[#8A1620]"
              />
              <span className="text-sm font-semibold text-[#23170F]">
                Enviar alerta automática a Telegram al cumplirse el tiempo
              </span>
            </label>
          </div>

          <div>
            <label
              htmlFor="task-notes-input"
              className="block font-gothic text-xs font-bold tracking-wider uppercase text-[#3A2513] mb-1.5"
            >
              Notas y detalles
            </label>
            <textarea
              id="task-notes-input"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={BLUEPRINT_LIMITS.TASK_NOTES_MAX}
              placeholder="Agrega pasos o recordatorios importantes..."
              className="w-full px-3.5 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620] resize-none"
            />
          </div>

          {/* Saved Links Section */}
          <div className="pt-3 border-t border-[#7A5932]/35 space-y-2.5">
            <span className="inline-flex items-center gap-1.5 font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513]">
              <Link2 className="w-3.5 h-3.5" />
              Enlaces para revisar después ({links.length}/{BLUEPRINT_LIMITS.MAX_LINKS})
            </span>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <input
                type="text"
                aria-label="Título del enlace"
                value={linkTitleInput}
                onChange={(e) => setLinkTitleInput(e.target.value)}
                maxLength={BLUEPRINT_LIMITS.LINK_TITLE_MAX}
                placeholder="Título (opcional)"
                className="sm:col-span-4 px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620]"
              />
              <input
                type="url"
                aria-label="URL del enlace"
                value={linkUrlInput}
                onChange={(e) => setLinkUrlInput(e.target.value)}
                placeholder="https://ejemplo.com/articulo"
                className="sm:col-span-6 px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620]"
              />
              <button
                type="button"
                onClick={handleAddLink}
                className="sm:col-span-2 inline-flex items-center justify-center gap-1 px-3 py-2 text-xs font-mono font-semibold border border-[#7A5932] bg-[#D6C198] hover:bg-[#CBB385] text-[#23170F] cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                Añadir
              </button>
            </div>

            {links.length > 0 && (
              <ul className="space-y-1.5">
                {links.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 bg-[#F5ECD7]/90 border border-[#8E6C42]/60 text-xs font-mono"
                  >
                    <div className="min-w-0 truncate text-[#1F150E]">
                      <strong>{item.title}</strong>{' '}
                      <span className="text-[#694B2D]">({item.url})</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveLink(item.id)}
                      aria-label={`Quitar enlace ${item.title}`}
                      className="p-1 text-[#8A1620] hover:bg-[#E5C6C2] cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Local IndexedDB Image Vault Uploader (Drag & Drop, Clipboard Paste, File Picker, External URL) */}
          <div className="pt-3 border-t border-[#7A5932]/35 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-gothic text-xs font-bold uppercase tracking-wider text-[#3A2513]">
                <ImageIcon className="w-3.5 h-3.5" />
                Imágenes locales ({images.length}/{BLUEPRINT_LIMITS.MAX_IMAGES})
              </span>
              <span className="text-[11px] font-mono text-[#5B4024]">
                Bóveda local (IndexedDB · alta calidad)
              </span>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingOver(true);
              }}
              onDragLeave={() => setIsDraggingOver(false)}
              onDrop={handleDrop}
              className={`p-3.5 border-2 border-dashed transition-colors text-center space-y-2 ${
                isDraggingOver
                  ? 'border-[#8A1620] bg-[#EFE1BF]'
                  : 'border-[#7A5932]/80 bg-[#EADBB8]/70'
              }`}
            >
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5">
                <label className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-mono font-semibold border border-[#7A5932] bg-[#151B28] hover:bg-[#222B3F] text-[#F2E6CE] cursor-pointer whitespace-nowrap">
                  <Upload className="w-3.5 h-3.5" />
                  {uploadingImage ? 'Guardando...' : 'Elegir imágenes'}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    multiple
                    onChange={(e) => void handleFileUpload(e)}
                    className="sr-only"
                  />
                </label>
                <span className="text-xs font-mono text-[#4A3219]">
                  Arrastra archivos aquí o pega capturas con <strong className="text-[#1F150E]">Ctrl+V</strong>
                </span>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                aria-label="URL de imagen"
                value={imageUrlInput}
                onChange={(e) => setImageUrlInput(e.target.value)}
                placeholder="O pega URL externa de imagen (https://...)"
                className="flex-1 px-3 py-2 bg-[#F5ECD7] border border-[#7A5932] text-[#1F150E] placeholder:text-[#7D664B] text-base focus:outline-none focus:border-[#8A1620]"
              />
              <button
                type="button"
                onClick={handleAddImageUrl}
                className="inline-flex items-center justify-center gap-1 px-3 py-2 text-xs font-mono font-semibold border border-[#7A5932] bg-[#D6C198] hover:bg-[#CBB385] text-[#23170F] cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                URL
              </button>
            </div>

            {images.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                {images.map((img) => (
                  <div
                    key={img.id}
                    className="relative group border border-[#7A5932] bg-[#141925] overflow-hidden"
                  >
                    <VaultImage
                      src={img.url}
                      alt={img.name}
                      className="w-full h-20 object-cover"
                      fallbackClassName="w-full h-20 flex flex-col items-center justify-center gap-1 px-2 text-center bg-[#101521] text-[#A99F8C]"
                    />
                    <div className="px-1.5 py-1 bg-[#0B0E17]/95 text-[10px] font-mono text-[#C7BDA9] truncate">
                      {img.sizeBytes ? `${formatBytesCompact(img.sizeBytes)} · ` : ''}
                      {img.name}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveImage(img)}
                      aria-label={`Quitar imagen ${img.name}`}
                      className="absolute top-1 right-1 p-1.5 bg-[#7D141D] text-[#F7EFE0] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-[#7A5932]/35 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={handleCancelClose}
              className="px-4 py-2 text-xs font-mono font-semibold uppercase tracking-wider border border-[#7A5932] text-[#3A2513] hover:bg-[#D2BE95] cursor-pointer whitespace-nowrap"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting || uploadingImage}
              className="px-5 py-2 text-xs font-gothic font-bold uppercase tracking-wider border border-[#C8A253] bg-[#8A1620] hover:bg-[#A61C28] text-[#F7EFE0] disabled:opacity-60 cursor-pointer whitespace-nowrap"
            >
              {submitting ? 'Guardando...' : editingTask ? 'Guardar cambios' : 'Crear tarea'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
