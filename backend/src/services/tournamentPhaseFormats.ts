/**
 * Read-only SQL fragments that describe a tournament by its stored phases.
 *
 * `tournaments.tournament_type` is only a summary: every format with several
 * phases and an elimination phase is stored as `swiss_elimination`, even
 * without a Swiss phase. Player-facing labels and filters therefore read the
 * phases. All fragments expect `tournaments` to be aliased as `t`.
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
