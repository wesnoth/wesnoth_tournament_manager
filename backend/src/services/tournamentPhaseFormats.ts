import type { PhaseDefinition, PhaseFormat } from '../tournament-engine/types.js';

/**
 * Helpers that describe a tournament by its phases.
 *
 * `tournaments.tournament_type` is only a summary: every format with several
 * phases and an elimination phase is stored as `swiss_elimination`, even
 * without a Swiss phase. Player-facing labels and filters therefore read the
 * phases. The SQL fragments expect `tournaments` to be aliased as `t`.
 */

/** Selected column: phase formats in playing order, comma-separated; null without phases. */
export const PHASE_FORMATS_COLUMN = `(
  SELECT GROUP_CONCAT(phases.format ORDER BY phases.phase_order SEPARATOR ',')
  FROM tournament_phases phases
  WHERE phases.tournament_id = t.id
) AS phase_formats`;

/** Phase format behind each value of the type filter. */
const FILTER_PHASE_FORMATS = new Map([
  ['swiss', 'swiss'],
  ['league', 'round_robin'],
  ['elimination', 'single_elimination'],
]);

/**
 * Condition matching the tournaments that have at least one phase of a type,
 * so a combined format is found under each of its parts. Tournaments without
 * stored phases, and values that are not a phase type, use the stored summary.
 */
export function tournamentTypeCondition(type: string): { sql: string; params: string[] } {
  const phaseFormat = FILTER_PHASE_FORMATS.get(type);
  if (!phaseFormat) return { sql: 't.tournament_type = ?', params: [type] };

  // The stored mix stands for a Swiss phase followed by an elimination phase.
  const summaryTypes = type === 'league' ? [type, type] : [type, 'swiss_elimination'];
  return {
    sql: `(EXISTS (SELECT 1 FROM tournament_phases phases WHERE phases.tournament_id = t.id AND phases.format = ?)
      OR (t.tournament_type IN (?, ?)
        AND NOT EXISTS (SELECT 1 FROM tournament_phases phases WHERE phases.tournament_id = t.id)))`,
    params: [phaseFormat, ...summaryTypes],
  };
}

/** English names of the phase formats, equal to the `option_type_*` texts of the interface. */
const PHASE_TYPE_NAMES: Record<PhaseFormat, string> = {
  swiss: 'Swiss',
  round_robin: 'League',
  single_elimination: 'Elimination',
};

/**
 * English tournament type for Discord messages, such as "League + Elimination".
 *
 * Follows the same rule as `tournamentTypeLabel` in the frontend, so Discord
 * and the application name a tournament alike: phases in playing order, with
 * consecutive phases of the same format counted once.
 */
export function describeTournamentType(phases: Pick<PhaseDefinition, 'order' | 'format'>[]): string {
  return [...phases]
    .sort((left, right) => left.order - right.order)
    .map((phase) => PHASE_TYPE_NAMES[phase.format])
    .filter((name, index, all) => name !== all[index - 1])
    .join(' + ');
}
