import i18n from 'i18next';
import type { TFunction } from 'i18next';

/** Badge colors for tournament and team statuses; unknown values fall back to grey. */
const tournamentStatusColors: Record<string, string> = {
  pending: '#FF9800',
  active: '#4CAF50',
  completed: '#2196F3',
  cancelled: '#f44336',
};

/** Badge colors for a participant's registration state. */
const participationStatusColors: Record<string, string> = {
  pending: '#FFC107',
  unconfirmed: '#2196F3',
  accepted: '#4CAF50',
  pending_replacement: '#FF9800',
  denied: '#f44336',
  cancelled: '#999',
};

export const getTournamentStatusColor = (status?: string | null) => tournamentStatusColors[status || ''] || '#999';

export const getParticipationStatusColor = (status?: string | null) => participationStatusColors[status || ''] || '#999';

/** Normalize a stored status to the suffix of its `option_*` locale key (`In Progress` → `in_progress`). */
export const normalizeStatusKey = (status?: string | null) => {
  if (!status) return 'pending';
  return status.toString().toLowerCase().replace(/\s+/g, '_').replace(/-+/g, '_');
};

/**
 * Translated label of a stored status. Statuses without an `option_*` key are
 * shown as stored, so a new backend status is still readable before it is
 * translated; an empty status reads as pending.
 */
export const statusLabel = (t: TFunction, status?: string | null) => {
  const key = `option_${normalizeStatusKey(status)}`;
  const translated = t(key);
  return translated !== key ? translated : (status || t('option_pending'));
};

/** Translated label of a tournament mode; an unknown stored mode is shown as stored. */
export const tournamentModeLabel = (t: TFunction, mode?: string) => {
  switch (mode) {
    case 'ranked':
    case 'unranked':
    case 'team':
      return t(`tournament.mode_${mode}`);
    default:
      return mode || t('not_available');
  }
};

/** Locale key of each phase format in a tournament type label. */
const phaseTypeKeys: Record<string, string> = {
  swiss: 'option_type_swiss',
  round_robin: 'option_type_league',
  single_elimination: 'option_type_elimination',
};

/** Phase formats meant by the stored type, for tournaments without stored phases. */
const storedTypeFormats: Record<string, string> = {
  swiss: 'swiss',
  league: 'round_robin',
  elimination: 'single_elimination',
  swiss_elimination: 'swiss,single_elimination',
};

/**
 * Translated tournament type, shared by every page so the same tournament
 * never reads differently. It is built from the phases in playing order
 * ("League + Elimination") because the stored type calls every multi-phase
 * format with an elimination phase `swiss_elimination`. Consecutive phases of
 * the same format count once: two elimination phases are still an elimination.
 * Internal values mean nothing to players, so an unknown type is not shown.
 */
export const tournamentTypeLabel = (
  t: TFunction,
  tournament: { tournament_type?: string | null; phase_formats?: string | null },
) => {
  const formats = (tournament.phase_formats || storedTypeFormats[tournament.tournament_type || ''] || '')
    .split(',')
    .filter((format, index, all) => phaseTypeKeys[format] && format !== all[index - 1]);
  return formats.map((format) => t(phaseTypeKeys[format])).join(' + ') || t('not_available');
};

/**
 * Date of an ISO timestamp in the selected interface language, or the "not
 * available" text when it is missing. The language comes from the shared
 * i18next instance so dates match the rest of the translated page instead of
 * the browser locale.
 */
export const formatTournamentDate = (t: TFunction, date?: string | null) =>
  date ? new Date(date).toLocaleDateString(i18n.language) : t('not_available');
