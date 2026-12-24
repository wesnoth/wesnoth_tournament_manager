import type { PoolConnection } from 'mysql2/promise';
import { pool } from '../config/database.js';
import { DomainError } from '../utils/clientError.js';
import {
  rankGroup, recalculateTiebreakers, runPhaseGameResultFollowUp, settleWithdrawnEntries, type ProgressionOutcome,
} from './competitionProgression.js';
import { isEntryInPlay, selectSubstituteCandidates } from './withdrawalRules.js';

/** Why an entry cannot be withdrawn. Stable codes: the interface translates them. */
export type WithdrawalBlockReason =
  | 'not_running'
  | 'already_withdrawn'
  | 'not_in_play'
  | 'last_active'
  | 'pending_replay'
  | 'replacement_required'
  | 'replacement_invalid';

const BLOCK_MESSAGES: Record<WithdrawalBlockReason, string> = {
  not_running: 'Entries can only be withdrawn while the tournament is in progress',
  already_withdrawn: 'This entry has already withdrawn',
  not_in_play: 'This entry has already been eliminated',
  last_active: 'The last active entry of the tournament cannot be withdrawn',
  pending_replay: 'Resolve the replay awaiting confirmation in this entry\'s games first',
  replacement_required: 'Choose who takes the place of the withdrawn entry, or nobody',
  replacement_invalid: 'The selected replacement is no longer available',
};

export class WithdrawalConflictError extends DomainError {
  constructor(public readonly reason: WithdrawalBlockReason) {
    super(BLOCK_MESSAGES[reason]);
    this.name = 'WithdrawalConflictError';
  }
}

export class WithdrawalEntryNotFoundError extends DomainError {
  constructor() {
    super('Tournament entry not found');
    this.name = 'WithdrawalEntryNotFoundError';
  }
}

export interface WithdrawalPreview {
  blocked_reason: WithdrawalBlockReason | null;
  /** The entry holds a place in a phase it has not played in, so someone may take it. */
  replaceable: boolean;
  /** The entry leaves a league or Swiss group whose other entries move up; nobody takes its place. */
  group_moves_up: boolean;
  /** Possible substitutes, best ranked first. */
  candidates: Array<{ entry_id: string; entry_name: string; rank_position: number | null }>;
}

interface PositionRow {
  entry_id: string;
  group_id: string;
  group_seed: number | null;
  group_status: string;
  phase_status: string;
  phase_order: number;
  format: string;
}

/** Latest compiled group of every entry plus whether it is still in play. */
async function loadPositions(
  connection: PoolConnection, tournamentId: string
): Promise<Map<string, { status: string; inPlay: boolean; latest: PositionRow | null }>> {
  const [entries] = await connection.execute<any[]>(
    `SELECT entries.id, entries.status,
            EXISTS (SELECT 1 FROM tournament_phase_entry_assignments assignments
                    JOIN tournament_phase_groups pass_groups ON pass_groups.id = assignments.group_id
                    JOIN tournament_phases pass_phases ON pass_phases.id = pass_groups.phase_id
                    WHERE pass_phases.tournament_id = entries.tournament_id AND pass_phases.status = 'draft'
                      AND assignments.assignment_type = 'direct_pass'
                      AND assignments.participant_id <=> entries.participant_id
                      AND assignments.team_id <=> entries.team_id) AS pending_direct_pass
     FROM tournament_entries entries WHERE entries.tournament_id = ?`,
    [tournamentId]
  );
  // Ordered by phase, so the last row of an entry is its furthest phase.
  const [rows] = await connection.execute<any[]>(
    `SELECT phase_entries.entry_id, phase_entries.group_id, phase_entries.group_seed,
            groups.status AS group_status, phases.status AS phase_status, phases.phase_order, phases.format,
            EXISTS (SELECT 1 FROM tournament_series lost
                    JOIN tournament_phase_rounds lost_rounds ON lost_rounds.id = lost.round_id
                    WHERE lost_rounds.group_id = groups.id AND lost.loser_entry_id = phase_entries.entry_id) AS lost_series,
            EXISTS (SELECT 1 FROM tournament_series open_series
                    JOIN tournament_phase_rounds open_rounds ON open_rounds.id = open_series.round_id
                    JOIN tournament_series_slots slots ON slots.series_id = open_series.id
                    WHERE open_rounds.group_id = groups.id AND slots.resolved_entry_id = phase_entries.entry_id
                      AND open_series.status NOT IN ('completed', 'cancelled')) AS open_series,
            EXISTS (SELECT 1 FROM tournament_phase_standings standings
                    JOIN tournament_advancement_rules rules
                      ON rules.source_group_id = standings.group_id AND rules.source_rank = standings.rank_position
                    JOIN tournament_phase_groups target_groups ON target_groups.id = rules.target_group_id
                    JOIN tournament_phases target_phases ON target_phases.id = target_groups.phase_id
                    WHERE standings.group_id = groups.id AND standings.entry_id = phase_entries.entry_id
                      AND target_phases.status = 'draft') AS pending_qualification
     FROM tournament_phase_entries phase_entries
     JOIN tournament_phase_groups groups ON groups.id = phase_entries.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     WHERE phases.tournament_id = ?
     ORDER BY phases.phase_order`,
    [tournamentId]
  );
  const latestByEntry = new Map(rows.map(row => [row.entry_id as string, row]));
  return new Map(entries.map(entry => {
    const latest = latestByEntry.get(entry.id) || null;
    return [entry.id as string, {
      status: entry.status as string,
      latest,
      inPlay: isEntryInPlay({
        entryStatus: entry.status,
        hasPendingDirectPass: Boolean(entry.pending_direct_pass),
        latest: latest && {
          phaseStatus: latest.phase_status,
          groupStatus: latest.group_status,
          format: latest.format,
          lostBracketSeries: Boolean(latest.lost_series),
          hasOpenSeries: Boolean(latest.open_series),
          holdsPendingQualification: Boolean(latest.pending_qualification),
        },
      }),
    }];
  }));
}

/**
 * Substitutes for an entry that reached a compiled phase through its group
 * rank and has not played there. "Played" is a completed game, which includes
 * a series awarded by the organizer; a bye leaves no game and does not count.
 *
 * `replaceable` is false for a first phase or a direct pass: neither has a
 * source group, so the opponent advances.
 */
async function loadReplacement(
  connection: PoolConnection, entryId: string, latest: PositionRow | null
): Promise<Pick<WithdrawalPreview, 'replaceable' | 'candidates'>> {
  const none = { replaceable: false, candidates: [] };
  if (!latest || latest.group_seed == null || !['ready', 'in_progress'].includes(latest.phase_status)) return none;
  const [sources] = await connection.execute<any[]>(
    `SELECT rules.source_group_id, phases.phase_order
     FROM tournament_advancement_rules rules
     JOIN tournament_phase_groups groups ON groups.id = rules.source_group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     WHERE rules.target_group_id = ? AND rules.target_seed = ?`,
    [latest.group_id, latest.group_seed]
  );
  if (!sources.length) return none;
  const [played] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM tournament_games games
     JOIN tournament_series series ON series.id = games.series_id
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     WHERE rounds.group_id = ? AND games.status = 'completed' AND (games.entry1_id = ? OR games.entry2_id = ?)`,
    [latest.group_id, entryId, entryId]
  );
  if (Number(played[0].count) > 0) return none;
  const [rows] = await connection.execute<any[]>(
    `SELECT standings.entry_id, standings.rank_position, entries.status AS entry_status,
            COALESCE(teams.name, users.nickname) AS entry_name,
            EXISTS (SELECT 1 FROM tournament_phase_entries later
                    JOIN tournament_phase_groups later_groups ON later_groups.id = later.group_id
                    JOIN tournament_phases later_phases ON later_phases.id = later_groups.phase_id
                    WHERE later.entry_id = standings.entry_id AND later_phases.phase_order > ?) AS in_later_phase
     FROM tournament_phase_standings standings
     JOIN tournament_entries entries ON entries.id = standings.entry_id
     LEFT JOIN tournament_teams teams ON teams.id = entries.team_id
     LEFT JOIN tournament_participants participants ON participants.id = entries.participant_id
     LEFT JOIN users_extension users ON users.id = participants.user_id
     WHERE standings.group_id = ? AND standings.entry_id <> ?`,
    [sources[0].phase_order, sources[0].source_group_id, entryId]
  );
  return {
    replaceable: true,
    candidates: selectSubstituteCandidates(rows.map(row => ({ ...row, in_later_phase: Boolean(row.in_later_phase) })) as any[])
      .map((row: any) => ({
        entry_id: row.entry_id, entry_name: row.entry_name, rank_position: row.rank_position == null ? null : Number(row.rank_position),
      })),
  };
}

async function planWithdrawal(
  connection: PoolConnection, tournamentId: string, entryId: string
): Promise<{ preview: WithdrawalPreview; latest: PositionRow | null }> {
  const [tournaments] = await connection.execute<any[]>(`SELECT status FROM tournaments WHERE id = ?`, [tournamentId]);
  const positions = await loadPositions(connection, tournamentId);
  const position = positions.get(entryId);
  if (!tournaments.length || !position) throw new WithdrawalEntryNotFoundError();
  const blocked = (reason: WithdrawalBlockReason) => ({
    preview: { blocked_reason: reason, replaceable: false, group_moves_up: false, candidates: [] }, latest: position.latest,
  });
  if (tournaments[0].status !== 'in_progress') return blocked('not_running');
  if (position.status === 'withdrawn') return blocked('already_withdrawn');
  if (!position.inPlay) return blocked('not_in_play');
  // Without another entry in play nobody could be awarded the tournament.
  if (![...positions].some(([id, other]) => id !== entryId && other.inPlay)) return blocked('last_active');
  // Same rule the competition view uses to show a replay awaiting a decision.
  const [replays] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM replays
     JOIN tournament_games games ON games.id = replays.tournament_game_id
     JOIN tournament_series series ON series.id = games.series_id
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     WHERE phases.tournament_id = ? AND (games.entry1_id = ? OR games.entry2_id = ?)
       AND games.status NOT IN ('completed', 'cancelled')
       AND replays.parse_status IN ('parsed', 'due') AND replays.integration_confidence = 1
       AND replays.match_id IS NULL AND replays.deleted_at IS NULL`,
    [tournamentId, entryId, entryId]
  );
  if (Number(replays[0].count) > 0) return blocked('pending_replay');
  const replacement = await loadReplacement(connection, entryId, position.latest);
  return {
    preview: {
      blocked_reason: null,
      group_moves_up: !replacement.replaceable && position.latest !== null && position.latest.format !== 'single_elimination',
      ...replacement,
    },
    latest: position.latest,
  };
}

/** What withdrawing an entry would involve, for the confirmation dialog. */
export async function previewWithdrawal(tournamentId: string, entryId: string): Promise<WithdrawalPreview> {
  const connection = await pool.getConnection();
  try {
    return (await planWithdrawal(connection, tournamentId, entryId)).preview;
  } finally {
    connection.release();
  }
}

/** Entries an organizer can currently withdraw; empty unless the tournament is running. */
export async function withdrawableEntryIds(tournamentId: string): Promise<Set<string>> {
  const connection = await pool.getConnection();
  try {
    const [tournaments] = await connection.execute<any[]>(`SELECT status FROM tournaments WHERE id = ?`, [tournamentId]);
    if (tournaments[0]?.status !== 'in_progress') return new Set();
    const positions = await loadPositions(connection, tournamentId);
    return new Set([...positions].filter(([, position]) => position.inPlay).map(([entryId]) => entryId));
  } finally {
    connection.release();
  }
}

/**
 * Give a withdrawn qualifier's exact place in a group to its substitute: seed,
 * pairings, and any bye already received. Nothing else in the group moves.
 * Schedules agreed by the previous entry are dropped, since the substitute and
 * the opponent have to agree on a time of their own.
 */
async function substituteEntry(
  connection: PoolConnection, groupId: string, entryId: string, replacementId: string
): Promise<void> {
  const seriesOfGroup = `SELECT series.id FROM tournament_series series
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id WHERE rounds.group_id = ?`;
  const [ownSeries] = await connection.execute<any[]>(
    `SELECT DISTINCT slots.series_id FROM tournament_series_slots slots
     WHERE slots.resolved_entry_id = ? AND slots.series_id IN (${seriesOfGroup})`,
    [entryId, groupId]
  );
  for (const { series_id: seriesId } of ownSeries) {
    await connection.execute(
      `DELETE confirmations FROM match_schedule_confirmations confirmations
       JOIN match_schedule_proposals proposals ON proposals.id = confirmations.proposal_id
       WHERE proposals.tournament_series_id = ?`, [seriesId]);
    await connection.execute(
      `DELETE slots FROM match_schedule_slots slots
       JOIN match_schedule_proposals proposals ON proposals.id = slots.proposal_id
       WHERE proposals.tournament_series_id = ?`, [seriesId]);
    await connection.execute(`DELETE FROM match_schedule_proposals WHERE tournament_series_id = ?`, [seriesId]);
    await connection.execute(
      `UPDATE tournament_series_slots SET resolved_entry_id = ? WHERE series_id = ? AND resolved_entry_id = ?`,
      [replacementId, seriesId, entryId]);
    // Only a structural bye can already name the entry as winner here.
    await connection.execute(
      `UPDATE tournament_series SET winner_entry_id = ? WHERE id = ? AND winner_entry_id = ?`,
      [replacementId, seriesId, entryId]);
    for (const column of ['entry1_id', 'entry2_id']) {
      await connection.execute(
        `UPDATE tournament_games SET ${column} = ? WHERE series_id = ? AND ${column} = ?`,
        [replacementId, seriesId, entryId]);
    }
  }
  await connection.execute(
    `UPDATE tournament_byes byes JOIN tournament_phase_rounds rounds ON rounds.id = byes.round_id
     SET byes.entry_id = ? WHERE rounds.group_id = ? AND byes.entry_id = ?`,
    [replacementId, groupId, entryId]);
  await connection.execute(
    `UPDATE tournament_phase_entries SET entry_id = ?, qualified_at = CURRENT_TIMESTAMP WHERE group_id = ? AND entry_id = ?`,
    [replacementId, groupId, entryId]);
  await connection.execute(
    `UPDATE tournament_phase_standings SET entry_id = ? WHERE group_id = ? AND entry_id = ?`,
    [replacementId, groupId, entryId]);
}

export interface WithdrawalResult {
  replacement_entry_id: string | null;
  awarded_series: number;
  /**
   * The withdrawal is stored, but compiling the next phase or finishing the
   * tournament failed; the organizer's retry action recovers it.
   */
  progression_failed: boolean;
  tournament_completed: boolean;
}

/**
 * Withdraw an entry for good, in one transaction: mark it, hand its place to
 * a substitute when it had not played in its new phase, and settle its series.
 *
 * `replacementEntryId` is the organizer's choice: an entry id, `null` for
 * nobody, or `undefined` when none was made. A choice is mandatory whenever
 * candidates exist, so a dialog opened before the qualifier advanced cannot
 * silently drop the place.
 */
export async function withdrawEntry(
  tournamentId: string, entryId: string, replacementEntryId: string | null | undefined
): Promise<WithdrawalResult> {
  const outcome: ProgressionOutcome = { completedRoundIds: [], completedPhaseId: null };
  let awardedSeries = 0;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    // Same lock as result recording: no game can finish while this runs.
    await connection.execute(`SELECT id FROM tournaments WHERE id = ? FOR UPDATE`, [tournamentId]);
    const { preview, latest } = await planWithdrawal(connection, tournamentId, entryId);
    if (preview.blocked_reason) throw new WithdrawalConflictError(preview.blocked_reason);
    if (preview.candidates.length > 0 && replacementEntryId === undefined) {
      throw new WithdrawalConflictError('replacement_required');
    }
    if (replacementEntryId && !preview.candidates.some(candidate => candidate.entry_id === replacementEntryId)) {
      throw new WithdrawalConflictError('replacement_invalid');
    }

    await connection.execute(`UPDATE tournament_entries SET status = 'withdrawn' WHERE id = ?`, [entryId]);
    if (latest && replacementEntryId) {
      await substituteEntry(connection, latest.group_id, entryId, replacementEntryId);
    } else if (latest) {
      await connection.execute(
        `UPDATE tournament_phase_entries SET status = 'withdrawn' WHERE group_id = ? AND entry_id = ?`,
        [latest.group_id, entryId]);
    }
    awardedSeries = (await settleWithdrawnEntries(connection, tournamentId, outcome)).awardedSeries;

    if (latest && !replacementEntryId) {
      const [groups] = await connection.execute<any[]>(
        `SELECT status FROM tournament_phase_groups WHERE id = ?`, [latest.group_id]);
      if (latest.group_status === 'completed') {
        // Its ranks have not been consumed yet (an entry is only in play here
        // while the next phase is uncompiled), so the others move up.
        await rankGroup(connection, latest.group_id, true);
      } else if (groups[0].status === 'in_progress' && latest.format !== 'single_elimination') {
        await recalculateTiebreakers(connection, latest.group_id);
        await rankGroup(connection, latest.group_id, false);
      }
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  let progressionFailed = false;
  let tournamentCompleted = false;
  try {
    tournamentCompleted = (await runPhaseGameResultFollowUp(tournamentId, outcome)).tournamentCompleted;
  } catch (error) {
    // The withdrawal is durable; reporting it as failed would invite a retry.
    progressionFailed = true;
    console.error('Progression after a tournament withdrawal failed:', error);
  }
  return {
    replacement_entry_id: replacementEntryId || null,
    awarded_series: awardedSeries,
    progression_failed: progressionFailed,
    tournament_completed: tournamentCompleted,
  };
}
