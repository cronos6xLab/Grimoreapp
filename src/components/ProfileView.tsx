import { useEffect, useState, type FormEvent } from 'react';
import { Check, Edit3, HardDrive } from 'lucide-react';
import type {
  CastleRoomNode,
  HudStats,
  TaskCategory,
  TaskItem,
  UserProfile,
} from '../types/grimoire';
import { formatBytesCompact, getVaultStorageStats } from '../utils/localImageVault';
import { CastleMinimapPanel } from './CastleMinimapPanel';
import { ChronicleView } from './ChronicleView';
import { EcclesiaVitalityGauge, GothicCornerFiligree } from './GothicArt';

interface ProfileViewProps {
  profile: UserProfile;
  stats: HudStats;
  rooms: CastleRoomNode[];
  tasks: TaskItem[];
  categories: TaskCategory[];
  telegramConnected: boolean;
  activeCategoryFilter: string;
  onUpdateDisplayName: (name: string) => void;
  onSelectCastleCategory: (categoryId: string) => void;
  onReopenTask: (task: TaskItem) => void;
  onDeleteTask: (task: TaskItem) => void;
}

type ProfileSection = 'vitalidad' | 'mapa' | 'cronica';

export function ProfileView({
  profile,
  stats,
  rooms,
  tasks,
  categories,
  telegramConnected,
  activeCategoryFilter,
  onUpdateDisplayName,
  onSelectCastleCategory,
  onReopenTask,
  onDeleteTask,
}: ProfileViewProps) {
  const [section, setSection] = useState<ProfileSection>('vitalidad');
  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState(profile.displayName);
  const [vaultStats, setVaultStats] = useState<{ count: number; totalBytes: number }>({
    count: 0,
    totalBytes: 0,
  });

  useEffect(() => {
    setNameInput(profile.displayName);
  }, [profile.displayName]);

  useEffect(() => {
    void getVaultStorageStats().then(setVaultStats);
  }, [tasks]);

  function handleSaveName(e: FormEvent) {
    e.preventDefault();
    if (nameInput.trim()) {
      onUpdateDisplayName(nameInput.trim());
    }
    setEditingName(false);
  }

  return (
    <div className="space-y-6">
      {/* Personal Local-Only Hunter Header (No Firebase / No External Database) */}
      <section
        aria-label="Perfil personal local del cazador"
        className="gothic-stone-panel relative border border-[#6E5321]/80 p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
      >
        <GothicCornerFiligree position="tl" tone="gold" />
        <GothicCornerFiligree position="tr" tone="gold" />

        <div className="space-y-1.5">
          <h1 className="font-gothic text-xl sm:text-2xl font-bold tracking-[0.08em] text-[#F2E6CE]">
            Perfil del Cazador
          </h1>

          {editingName ? (
            <form onSubmit={handleSaveName} className="flex flex-wrap items-center gap-2 pt-0.5">
              <input
                type="text"
                aria-label="Nombre del cazador"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                maxLength={80}
                className="px-2.5 py-1 bg-[#090C14] border border-[#C8A253] text-sm font-mono text-[#F5EAD6] focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 px-3 py-1 text-xs font-mono border border-[#C8A253] bg-[#8A1620] text-[#F7EFE0] cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                Guardar
              </button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-mono text-[#A99F8C]">
              <span className="text-[#E6C67A] font-semibold">{profile.displayName}</span>
              <button
                type="button"
                onClick={() => setEditingName(true)}
                aria-label="Editar nombre del cazador"
                className="inline-flex items-center gap-1 text-[11px] text-[#C8A253] hover:underline cursor-pointer"
              >
                <Edit3 className="w-3 h-3" />
                Cambiar
              </button>
              <span aria-hidden="true">·</span>
              <span>Uso personal exclusivo · Memoria local del navegador</span>
            </div>
          )}
        </div>

        <div className="shrink-0 flex items-center gap-2.5 px-3.5 py-2 bg-[#0B0F1A] border border-[#6E5321]/70 text-xs font-mono text-[#C7BDA9]">
          <HardDrive className="w-4 h-4 text-[#E6C67A] shrink-0" />
          <div className="tabular-nums">
            <div className="text-[#EDE3CE] font-semibold">Bóveda local activa</div>
            <div className="text-[11px] text-[#A99F8C]">
              {vaultStats.count} imagen{vaultStats.count === 1 ? '' : 'es'} ({formatBytesCompact(vaultStats.totalBytes)})
            </div>
          </div>
        </div>
      </section>

      {/* Clean Segmented Switcher */}
      <div
        role="tablist"
        aria-label="Secciones de perfil"
        className="inline-flex flex-nowrap items-center gap-1 bg-[#090C14] p-1 border border-[#6E5321]/65 overflow-x-auto max-w-full"
      >
        {(
          [
            { id: 'vitalidad', label: 'Estado HP / MP' },
            { id: 'mapa', label: 'Mapa del Castillo' },
            { id: 'cronica', label: 'Crónica' },
          ] as const
        ).map((tab) => {
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSection(tab.id)}
              className={`px-3.5 py-2 text-xs font-gothic font-semibold tracking-wider uppercase cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                active
                  ? 'bg-[#8A1620] text-[#F7EFE0]'
                  : 'text-[#A99F8C] hover:text-[#EDE3CE]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Separated Card Views inside Profile */}
      {section === 'vitalidad' && (
        <div className="space-y-5">
          <EcclesiaVitalityGauge
            stats={stats}
            telegramConnected={telegramConnected}
          />

          <section
            aria-label="Resumen de atributos del perfil"
            className="gothic-stone-panel relative border border-[#6E5321]/75 p-5 sm:p-6"
          >
            <GothicCornerFiligree position="tl" tone="silver" />
            <GothicCornerFiligree position="tr" tone="silver" />
            <h2 className="font-gothic text-base font-bold tracking-[0.1em] text-[#F2E6CE] uppercase pb-3 border-b border-[#C8A253]/25">
              Resumen de Progreso
            </h2>
            <dl className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-4 font-mono tabular-nums">
              <div className="p-3.5 bg-[#0C101A] border border-[#2B344A]">
                <dt className="text-[11px] text-[#A99F8C] uppercase">Pendientes</dt>
                <dd className="mt-1 text-xl font-bold text-[#F5EAD6]">{stats.pendingCount}</dd>
              </div>
              <div className="p-3.5 bg-[#0C101A] border border-[#2B344A]">
                <dt className="text-[11px] text-[#A99F8C] uppercase">Completadas</dt>
                <dd className="mt-1 text-xl font-bold text-[#7CC8FF]">{stats.completedCount}</dd>
              </div>
              <div className="p-3.5 bg-[#0C101A] border border-[#2B344A]">
                <dt className="text-[11px] text-[#A99F8C] uppercase">Vencidas</dt>
                <dd
                  className={`mt-1 text-xl font-bold ${
                    stats.overdueCount > 0 ? 'text-[#F05A66]' : 'text-[#EDE3CE]'
                  }`}
                >
                  {stats.overdueCount}
                </dd>
              </div>
              <div className="p-3.5 bg-[#0C101A] border border-[#2B344A]">
                <dt className="text-[11px] text-[#A99F8C] uppercase">Categorías</dt>
                <dd className="mt-1 text-xl font-bold text-[#E6C67A]">{categories.length}</dd>
              </div>
            </dl>
          </section>
        </div>
      )}

      {section === 'mapa' && (
        <div className="max-w-3xl mx-auto">
          <CastleMinimapPanel
            rooms={rooms}
            stats={stats}
            activeCategoryId={activeCategoryFilter}
            onSelectCategory={onSelectCastleCategory}
          />
          <p className="mt-3 text-center text-xs font-mono text-[#A99F8C]">
            Pulsa cualquier cámara del castillo para abrir la pantalla de Tareas filtrada por esa categoría.
          </p>
        </div>
      )}

      {section === 'cronica' && (
        <ChronicleView
          tasks={tasks}
          categories={categories}
          onReopenTask={onReopenTask}
          onDeleteTask={onDeleteTask}
        />
      )}
    </div>
  );
}
