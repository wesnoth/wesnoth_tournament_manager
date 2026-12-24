import { randomUUID } from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { pool } from '../config/database.js';
import {
  notifyPhaseCompleted,
  notifyRoundStandings,
  notifyTournamentFinished,
} from '../services/tournamentPhaseDiscordService.js';
import { compileNextPhaseCompetition, resolveEliminationByes } from './competitionCompiler.js';
import {
  opponentMatchPercentage, orderEliminationStandings, orderThirdPlaceStandings, orderWithdrawnLast, selectSwissByeEntry,
} from './pairingAlgorithms.js';
import { DomainError } from '../utils/clientError.js';

export interface PhaseGameResultMetadata {
  map: string | null;
  winnerFaction: string | null;
  loserFaction: string | null;
  winnerSide: number | null;
}

export interface PhaseGameConfirmation {
  /** Entry whose participant submitted the report. */
  entryId: string;
  comments: string | null;
  rating: number | null;
}

/** Extract display metadata from the normalized replay summary for v2 games. */
export function phaseGameDisplayMetadata(parseSummary: any): PhaseGameResultMetadata {
  const victory = parseSummary?.replayVictory || {};
  const winnerName = String(victory.winner_name || '').toLowerCase();
  const loserName = String(victory.loser_name || '').toLowerCase();
  const players = Array.isArray(parseSummary?.forumPlayers) ? parseSummary.forumPlayers : [];
  const winner = players.find((player: any) => String(player?.user_name || '').toLowerCase() === winnerName);
  const loser = players.find((player: any) => String(player?.user_name || '').toLowerCase() === loserName);
  const resolvedFactions = parseSummary?.resolvedFactions || {};
  const forumFactions = parseSummary?.forumFactions || {};
  const factionFor = (player: any, fallback: string | null) => {
    if (!player) return fallback;
    return resolvedFactions[`side${player.side_number}`]
      || forumFactions[`side${player.side_number}`]
      || fallback;
  };
  const detectedTeams = Object.values(parseSummary?.detectedTeams || {}) as any[];
  const winnerTeam = detectedTeams.find(team =>
    Array.isArray(team?.members)
      && team.members.some((member: string) => member.toLowerCase() === winnerName)
  );
  const loserTeam = winnerTeam
    ? detectedTeams.find(team => team.team_id !== winnerTeam.team_id)
    : null;
  return {
    map: parseSummary?.resolvedMap || parseSummary?.finalMap
      || parseSummary?.selectedMapName || parseSummary?.forumMap || null,
    winnerFaction: winnerTeam
      ? winnerTeam.factions?.join(', ') || null
      : factionFor(winner, victory.winner_faction || null),
    loserFaction: loserTeam
      ? loserTeam.factions?.join(', ') || null
      : factionFor(loser, victory.loser_faction || null),
    winnerSide: winnerTeam ? null : winner?.side_number || victory.winner_side || null,
  };
}

/**
 * Orient replay display metadata to a winner chosen outside the replay: an
 * organizer resolving a confidence-one replay, or a participant confirming
 * it with "I won" / "I lost".
 *
 * `phaseGameDisplayMetadata` describes the replay's own victory claim. When
 * the chosen winner is the replay's loser, the factions swap and the winner
 * side becomes the other side of a 1v1 (team games carry no side). When the
 * parse job could not map the replay winner to an entry, the orientation is
 * unknown, so only the map is kept rather than storing possibly inverted
 * factions.
 */
export function orientPhaseGameMetadata(
  metadata: PhaseGameResultMetadata,
  replayWinnerEntryId: string | null | undefined,
  chosenWinnerEntryId: string
): PhaseGameResultMetadata {
  if (!replayWinnerEntryId) {
    return { map: metadata.map, winnerFaction: null, loserFaction: null, winnerSide: null };
  }
  if (replayWinnerEntryId === chosenWinnerEntryId) return metadata;
  return {
    map: metadata.map,
    winnerFaction: metadata.loserFaction,
    loserFaction: metadata.winnerFaction,
    winnerSide: metadata.winnerSide === 1 ? 2 : metadata.winnerSide === 2 ? 1 : null,
  };
}

/**
 * Recalculate materialized percentage tiebreakers from completed series and games.
 * Percentages use 0..100 storage. A player with no relevant games has zero; this
 * prevents NaN values and keeps deterministic initial ordering by preclassification.
 * OMP measures opponents by their played series only: bye and league-rest
 * points are read per entry and removed (see opponentMatchPercentage).
 */
export async function recalculateTiebreakers(connection: any, groupId: string): Promise<void> {
  const [standingRows] = await connection.execute(
    `SELECT entry_id, matches_played, points,
            (SELECT COALESCE(SUM(byes.points_awarded), 0)
             FROM tournament_byes byes
             JOIN tournament_phase_rounds bye_rounds ON bye_rounds.id = byes.round_id
             WHERE bye_rounds.group_id = tournament_phase_standings.group_id
               AND byes.entry_id = tournament_phase_standings.entry_id) AS bye_points
     FROM tournament_phase_standings WHERE group_id = ?`,
    [groupId]
  );
  const [seriesRows] = await connection.execute(
    `SELECT series.id,
            MAX(CASE WHEN slots.slot_number = 1 THEN slots.resolved_entry_id END) AS entry1_id,
            MAX(CASE WHEN slots.slot_number = 2 THEN slots.resolved_entry_id END) AS entry2_id
     FROM tournament_series series
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_series_slots slots ON slots.series_id = series.id
     WHERE rounds.group_id = ? AND series.status = 'completed' AND series.loser_entry_id IS NOT NULL
     GROUP BY series.id`,
    [groupId]
  );
  const [gameRows] = await connection.execute(
    `SELECT games.entry1_id, games.entry2_id, games.winner_entry_id
     FROM tournament_games games
     JOIN tournament_series series ON series.id = games.series_id
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     WHERE rounds.group_id = ?
       AND games.status = 'completed'
       AND games.organizer_action IS NULL`,
    [groupId]
  );
  const standings = new Map(standingRows.map((row: any) => [row.entry_id, row]));
  const opponents = new Map<string, string[]>();
  for (const series of seriesRows) {
    opponents.set(series.entry1_id, [...(opponents.get(series.entry1_id) || []), series.entry2_id]);
    opponents.set(series.entry2_id, [...(opponents.get(series.entry2_id) || []), series.entry1_id]);
  }
  const gameTotals = new Map<string, { played: number; won: number }>();
  for (const game of gameRows) {
    for (const entryId of [game.entry1_id, game.entry2_id]) {
      const totals = gameTotals.get(entryId) || { played: 0, won: 0 };
      totals.played += 1;
      if (game.winner_entry_id === entryId) totals.won += 1;
      gameTotals.set(entryId, totals);
    }
  }
  const percentage = (numerator: number, denominator: number) => denominator > 0 ? (numerator / denominator) * 100 : 0;
  const gwp = new Map<string, number>();
  for (const row of standingRows) {
    const games = gameTotals.get(row.entry_id) || { played: 0, won: 0 };
    gwp.set(row.entry_id, percentage(games.won, games.played));
  }
  for (const row of standingRows) {
    const faced = opponents.get(row.entry_id) || [];
    const omp = faced.length
      ? faced.reduce((sum, opponentId) => {
        const opponent = standings.get(opponentId) as any;
        return sum + opponentMatchPercentage(
          Number(opponent?.points || 0), Number(opponent?.bye_points || 0), Number(opponent?.matches_played || 0)
        );
      }, 0) / faced.length
      : 0;
    const ogp = faced.length ? faced.reduce((sum, opponentId) => sum + (gwp.get(opponentId) || 0), 0) / faced.length : 0;
    await connection.execute(
      `UPDATE tournament_phase_standings SET omp = ?, gwp = ?, ogp = ? WHERE group_id = ? AND entry_id = ?`,
      [omp, gwp.get(row.entry_id) || 0, ogp, groupId, row.entry_id]
    );
  }
}

/**
 * Write the group order. A withdrawn entry ranks behind every active one
 * (orderWithdrawnLast), except in a deciding bracket: there it keeps the round
 * it reached, so a finalist who withdraws is still the runner-up.
 */
export async function rankGroup(connection: any, groupId: string, finalize: boolean): Promise<void> {
  const [rows] = await connection.execute(
    `SELECT standings.entry_id, entries.status AS entry_status
     FROM tournament_phase_standings standings
     JOIN tournament_entries entries ON entries.id = standings.entry_id
     WHERE standings.group_id = ?
     ORDER BY standings.points DESC, standings.wins DESC, standings.omp DESC,
              standings.gwp DESC, standings.ogp DESC, entries.initial_seed`,
    [groupId]
  );
  const withdrawn = new Set<string>(
    rows.filter((row: any) => row.entry_status === 'withdrawn').map((row: any) => row.entry_id as string)
  );
  let rankedRows = rows;
  let decidesTournament = false;
  const [formatRows] = await connection.execute(
    `SELECT phases.format FROM tournament_phase_groups groups
     JOIN tournament_phases phases ON phases.id = groups.phase_id WHERE groups.id = ?`,
    [groupId]
  );
  if (formatRows[0]?.format === 'single_elimination') {
    // Bracket progress, not points, orders an elimination group: the ranks
    // feed the next phase's advancement rules, so the survivors of a cut
    // bracket must hold the top ranks (see orderEliminationStandings).
    const [outcomes] = await connection.execute(
      `SELECT rounds.round_number, series.series_role, series.loser_entry_id
       FROM tournament_series series
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       WHERE rounds.group_id = ? AND series.status = 'completed'`,
      [groupId]
    );
    const progress = [...outcomes];
    if (withdrawn.size > 0) {
      const [feeds] = await connection.execute(
        `SELECT COUNT(*) AS count FROM tournament_advancement_rules WHERE source_group_id = ?`, [groupId]);
      decidesTournament = Number(feeds[0].count) === 0;
      // A series between two withdrawn entries was cancelled without a loser.
      // Both fell in that round; without this they would rank as undefeated.
      const [cancelled] = await connection.execute(
        `SELECT rounds.round_number, series.series_role, slots.resolved_entry_id AS loser_entry_id
         FROM tournament_series series
         JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
         JOIN tournament_series_slots slots ON slots.series_id = series.id
         WHERE rounds.group_id = ? AND series.status = 'cancelled' AND slots.resolved_entry_id IS NOT NULL`,
        [groupId]
      );
      progress.push(...cancelled);
    }
    // Within one round, entries that stayed rank before the ones that withdrew.
    rankedRows = orderEliminationStandings(orderWithdrawnLast(rows, withdrawn), progress);
  }
  if (withdrawn.size > 0 && !decidesTournament) rankedRows = orderWithdrawnLast(rankedRows, withdrawn);
  const [decidingSeries] = await connection.execute(
    `SELECT series.series_role, series.winner_entry_id, series.loser_entry_id
       FROM tournament_series series
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       WHERE rounds.group_id = ? AND (series.series_role = 'third_place'
          OR rounds.round_number = (
            SELECT MAX(round_number) FROM tournament_phase_rounds WHERE group_id = ?
          ) AND series.series_position = 1)`,
    [groupId, groupId]
  );
  const final = decidingSeries.find((row: any) => row.series_role !== 'third_place');
  const bronze = decidingSeries.find((row: any) => row.series_role === 'third_place');
  if (final?.winner_entry_id && final?.loser_entry_id && bronze?.winner_entry_id && bronze?.loser_entry_id) {
    // Match outcomes outrank accumulated points: the semifinal losers have
    // equal progress until their deciding bronze series is completed.
    rankedRows = orderThirdPlaceStandings(rankedRows, final.winner_entry_id, final.loser_entry_id,
      bronze.winner_entry_id, bronze.loser_entry_id);
  }
  for (const [index, row] of rankedRows.entries()) {
    await connection.execute(
      `UPDATE tournament_phase_standings
       SET rank_position = ?, finalized_at = ${finalize ? 'CURRENT_TIMESTAMP' : 'NULL'}
       WHERE group_id = ? AND entry_id = ?`,
      [index + 1, groupId, row.entry_id]
    );
  }
}

/**
 * Pair a later Swiss round from the standings just finalized for the previous
 * round. With an odd field the bye is chosen first (lowest-ranked entry without
 * an earlier bye, see selectSwissByeEntry); the rest are paired top-down,
 * avoiding rematches when an unplayed opponent exists. Withdrawn entries are
 * left out; a single remaining entry gets a bye and the round has no series.
 */
async function createSwissRoundPairings(connection: any, roundId: string, bestOf: number, groupId: string): Promise<void> {
  const [standings] = await connection.execute(
    `SELECT standings.entry_id, standings.byes
     FROM tournament_phase_standings standings
     JOIN tournament_entries entries ON entries.id = standings.entry_id
     WHERE standings.group_id = ? AND entries.status <> 'withdrawn'
     ORDER BY standings.points DESC, standings.wins DESC, entries.initial_seed`,
    [groupId]
  );
  const [playedRows] = await connection.execute(
    `SELECT LEAST(slot1.resolved_entry_id, slot2.resolved_entry_id) AS entry1,
            GREATEST(slot1.resolved_entry_id, slot2.resolved_entry_id) AS entry2
     FROM tournament_series series
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_series_slots slot1 ON slot1.series_id = series.id AND slot1.slot_number = 1
     JOIN tournament_series_slots slot2 ON slot2.series_id = series.id AND slot2.slot_number = 2
     WHERE rounds.group_id = ?`,
    [groupId]
  );
  const played = new Set(playedRows.map((row: any) => `${row.entry1}:${row.entry2}`));
  const ranked = standings.map((row: any) => row.entry_id as string);
  const byeEntry = selectSwissByeEntry(
    ranked, new Set(standings.filter((row: any) => Number(row.byes) > 0).map((row: any) => row.entry_id as string))
  );
  const waiting = ranked.filter((entryId: string) => entryId !== byeEntry);
  let position = 1;
  while (waiting.length > 1) {
    const first = waiting.shift()!;
    let opponentIndex = waiting.findIndex((candidate: string) => {
      const pair = [first, candidate].sort().join(':');
      return !played.has(pair);
    });
    if (opponentIndex < 0) opponentIndex = 0;
    const second = waiting.splice(opponentIndex, 1)[0];
    const seriesId = randomUUID();
    await connection.execute(
      `INSERT INTO tournament_series (id, round_id, series_position, status, best_of, wins_required)
       VALUES (?, ?, ?, 'ready', ?, ?)`,
      [seriesId, roundId, position, bestOf, Math.floor(bestOf / 2) + 1]
    );
    for (const [slotIndex, entryId] of [first, second].entries()) {
      await connection.execute(
        `INSERT INTO tournament_series_slots
           (id, series_id, slot_number, source_type, resolved_entry_id, resolved_at)
         VALUES (?, ?, ?, 'direct', ?, CURRENT_TIMESTAMP)`,
        [randomUUID(), seriesId, slotIndex + 1, entryId]
      );
    }
    await connection.execute(
      `INSERT INTO tournament_games (id, series_id, game_number, entry1_id, entry2_id, status)
       VALUES (?, ?, 1, ?, ?, 'pending')`,
      [randomUUID(), seriesId, first, second]
    );
    position += 1;
  }
  if (byeEntry) {
    await connection.execute(
      `INSERT INTO tournament_byes (id, round_id, entry_id, points_awarded) VALUES (?, ?, ?, 1.00)`,
      [randomUUID(), roundId, byeEntry]
    );
    await connection.execute(
      `UPDATE tournament_phase_standings SET byes = byes + 1, points = points + 1 WHERE group_id = ? AND entry_id = ?`,
      [groupId, byeEntry]
    );
  }
}

/** How an organizer resolved a series without a played game. */
/** A result was sent for a phase that is prepared but not started yet. */
export class PhaseNotStartedError extends DomainError {
  constructor() {
    super('The phase of this game has not started');
    this.name = 'PhaseNotStartedError';
  }
}

export type OrganizerAction = 'admin_award' | 'forfeit' | 'withdrawal';

/** Rounds and phase closed by one transaction, for the post-commit follow-up. */
export interface ProgressionOutcome {
  /** In completion order. Withdrawals can close several rounds at once. */
  completedRoundIds: string[];
  /** At most one: the next phase is only compiled after the commit. */
  completedPhaseId: string | null;
}

/** What a recorded game completed, used to run the post-commit follow-up. */
export interface PhaseGameResultOutcome extends ProgressionOutcome {
  seriesCompleted: boolean;
}

interface RoundContext {
  round_id: string;
  round_number: number;
  group_id: string;
  phase_id: string;
  format: string;
}

/** Close a group, and its phase, once nothing in them is left to play. */
async function finishGroupIfResolved(
  connection: PoolConnection, groupId: string, phaseId: string, outcome: ProgressionOutcome
): Promise<void> {
  // Open league rounds can finish in any order. Check all rounds after
  // every completion, even when a higher numbered round exists.
  const [groupRemaining] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM tournament_phase_rounds WHERE group_id = ? AND status NOT IN ('completed', 'cancelled')`,
    [groupId]
  );
  if (Number(groupRemaining[0].count) === 0) {
    await rankGroup(connection, groupId, true);
    await connection.execute(`UPDATE tournament_phase_groups SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`, [groupId]);
  }
  const [phaseRemaining] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM tournament_phase_groups WHERE phase_id = ? AND status NOT IN ('completed', 'cancelled')`,
    [phaseId]
  );
  if (Number(phaseRemaining[0].count) === 0) {
    outcome.completedPhaseId = phaseId;
    await connection.execute(`UPDATE tournament_phases SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`, [phaseId]);
  }
}

/** Close a round without open series, rank its group, and open the next round. */
async function finishRoundIfResolved(
  connection: PoolConnection, round: RoundContext, outcome: ProgressionOutcome
): Promise<void> {
  const [remainingRows] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM tournament_series WHERE round_id = ? AND status NOT IN ('completed', 'cancelled')`,
    [round.round_id]
  );
  if (Number(remainingRows[0].count) !== 0) return;
  outcome.completedRoundIds.push(round.round_id);
  await connection.execute(`UPDATE tournament_phase_rounds SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`, [round.round_id]);
  await recalculateTiebreakers(connection, round.group_id);
  await rankGroup(connection, round.group_id, false);
  const [nextRounds] = await connection.execute<any[]>(
    `SELECT id, best_of FROM tournament_phase_rounds WHERE group_id = ? AND round_number = ? AND status = 'pending'`,
    [round.group_id, Number(round.round_number) + 1]
  );
  if (nextRounds.length) {
    if (round.format === 'swiss') {
      await createSwissRoundPairings(connection, nextRounds[0].id, nextRounds[0].best_of, round.group_id);
    }
    // Elimination games are compiled in advance and Swiss games are
    // paired only after the preceding standings are final. Activate only
    // pending rounds: open leagues may have already finished the next
    // round, and its status and start time must remain unchanged.
    await connection.execute(
      `UPDATE tournament_phase_rounds
       SET status = 'in_progress', starts_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'pending'`,
      [nextRounds[0].id]
    );
  }
  await finishGroupIfResolved(connection, round.group_id, round.phase_id, outcome);
}

/**
 * Resolve everything that withdrawn entries leave open in the running phases:
 * award their series to the opponent, cancel a series between two withdrawn
 * entries, and close the rounds and groups that no longer have a series.
 *
 * Repeatable by design. A withdrawn entry can meet an opponent that is only
 * known later (an elimination feeder, a phase that had not started), so this
 * runs after the withdrawal, after every recorded result, and when a phase
 * starts. Each step can unlock another one (a closed Swiss round pairs the
 * next), so it repeats until nothing changes. Every step resolves a series,
 * round, or group for good, which guarantees termination.
 *
 * Only running phases are touched: closing rounds of a phase that has not
 * started would conflict with starting it later. League series wait for their
 * round to open for the same reason; bracket series do not, because a bracket
 * round cannot close before the rounds that feed it.
 *
 * The caller holds the tournament row lock and commits.
 */
export async function settleWithdrawnEntries(
  connection: PoolConnection, tournamentId: string, outcome: ProgressionOutcome
): Promise<{ awardedSeries: number }> {
  let awardedSeries = 0;
  const [withdrawnRows] = await connection.execute<any[]>(
    `SELECT COUNT(*) AS count FROM tournament_entries WHERE tournament_id = ? AND status = 'withdrawn'`, [tournamentId]);
  if (Number(withdrawnRows[0].count) === 0) return { awardedSeries };

  for (;;) {
    const [brackets] = await connection.execute<any[]>(
      `SELECT groups.id FROM tournament_phase_groups groups
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? AND phases.status = 'in_progress' AND groups.status = 'in_progress'
         AND phases.format = 'single_elimination'`,
      [tournamentId]
    );
    for (const bracket of brackets) await resolveEliminationByes(connection, bracket.id);

    const [seriesRows] = await connection.execute<any[]>(
      `SELECT series.id, entry1.id AS entry1_id, entry1.status AS entry1_status,
              entry2.id AS entry2_id, entry2.status AS entry2_status
       FROM tournament_series series
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN tournament_series_slots slot1 ON slot1.series_id = series.id AND slot1.slot_number = 1
       JOIN tournament_series_slots slot2 ON slot2.series_id = series.id AND slot2.slot_number = 2
       JOIN tournament_entries entry1 ON entry1.id = slot1.resolved_entry_id
       JOIN tournament_entries entry2 ON entry2.id = slot2.resolved_entry_id
       WHERE phases.tournament_id = ? AND phases.status = 'in_progress'
         AND series.status IN ('ready', 'in_progress')
         AND (rounds.status = 'in_progress' OR phases.format = 'single_elimination')
         AND (entry1.status = 'withdrawn' OR entry2.status = 'withdrawn')
       ORDER BY rounds.round_number, series.series_position LIMIT 1`,
      [tournamentId]
    );
    if (seriesRows.length) {
      const series = seriesRows[0];
      if (series.entry1_status === 'withdrawn' && series.entry2_status === 'withdrawn') {
        await connection.execute(
          `UPDATE tournament_games SET status = 'cancelled' WHERE series_id = ? AND status IN ('pending', 'in_progress')`, [series.id]);
        await connection.execute(`UPDATE tournament_series SET status = 'cancelled' WHERE id = ?`, [series.id]);
      } else {
        const [games] = await connection.execute<any[]>(
          `SELECT id FROM tournament_games WHERE series_id = ? AND status IN ('pending', 'in_progress')
           ORDER BY game_number DESC LIMIT 1`, [series.id]);
        if (!games.length) throw new Error(`Series ${series.id} has no open game to award`);
        const winnerId = series.entry1_status === 'withdrawn' ? series.entry2_id : series.entry1_id;
        await applyGameResult(connection, tournamentId, games[0].id, winnerId, outcome, null, 'withdrawal');
        awardedSeries += 1;
      }
      continue;
    }

    const [roundRows] = await connection.execute<any[]>(
      `SELECT rounds.id AS round_id, rounds.round_number, groups.id AS group_id, phases.id AS phase_id, phases.format
       FROM tournament_phase_rounds rounds
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? AND phases.status = 'in_progress' AND rounds.status = 'in_progress'
         AND NOT EXISTS (SELECT 1 FROM tournament_series series
                         WHERE series.round_id = rounds.id AND series.status NOT IN ('completed', 'cancelled'))
       ORDER BY rounds.round_number LIMIT 1`,
      [tournamentId]
    );
    if (roundRows.length) {
      await finishRoundIfResolved(connection, roundRows[0], outcome);
      continue;
    }

    // A league group whose every entry withdrew before it was compiled has no
    // rounds at all, so no round completion can ever close it.
    const [groupRows] = await connection.execute<any[]>(
      `SELECT groups.id AS group_id, phases.id AS phase_id
       FROM tournament_phase_groups groups
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? AND phases.status = 'in_progress' AND groups.status = 'in_progress'
         AND NOT EXISTS (SELECT 1 FROM tournament_phase_rounds rounds
                         WHERE rounds.group_id = groups.id AND rounds.status NOT IN ('completed', 'cancelled'))
       LIMIT 1`,
      [tournamentId]
    );
    if (!groupRows.length) return { awardedSeries };
    await finishGroupIfResolved(connection, groupRows[0].group_id, groupRows[0].phase_id, outcome);
  }
}

/**
 * Record one game and progress its series, round, group, and phase inside the
 * caller's transaction.
 *
 * Locks the tournament row first (serializing result recording with manual
 * recalculation), then the game row, and refuses a game that is already
 * completed, so two integrations of the same game can never both write.
 * Administrative actions award the series immediately through its required
 * winning score; the marked game remains presentation evidence, not a played
 * game for percentage tiebreakers.
 *
 * Any failure throws and the caller must roll back. Nothing here commits, and
 * no notification or next-phase work runs: that is the caller's post-commit
 * step (runPhaseGameResultFollowUp), so a rolled-back result never announces
 * anything.
 */
export async function recordPhaseGameResultInTransaction(
  connection: PoolConnection,
  tournamentId: string,
  gameId: string,
  winnerEntryId: string,
  matchId?: string | null,
  organizerAction?: OrganizerAction,
  metadata?: PhaseGameResultMetadata | null,
  confirmation?: PhaseGameConfirmation | null
): Promise<PhaseGameResultOutcome> {
  // Serialize result recording and manual recalculation before reading standings.
  await connection.execute(`SELECT id FROM tournaments WHERE id = ? FOR UPDATE`, [tournamentId]);
  const outcome: ProgressionOutcome = { completedRoundIds: [], completedPhaseId: null };
  const seriesCompleted = await applyGameResult(
    connection, tournamentId, gameId, winnerEntryId, outcome, matchId, organizerAction, metadata, confirmation
  );
  // The result may have paired its winner with an entry that already withdrew.
  await settleWithdrawnEntries(connection, tournamentId, outcome);
  return { seriesCompleted, ...outcome };
}

/**
 * Write one game result and progress its series and round. Shared by recorded
 * results and withdrawal awards; the caller holds the tournament row lock.
 * Closed rounds and phases are added to `outcome`. Returns whether the series
 * was completed.
 */
async function applyGameResult(
  connection: PoolConnection,
  tournamentId: string,
  gameId: string,
  winnerEntryId: string,
  outcome: ProgressionOutcome,
  matchId?: string | null,
  organizerAction?: OrganizerAction,
  metadata?: PhaseGameResultMetadata | null,
  confirmation?: PhaseGameConfirmation | null
): Promise<boolean> {
  let seriesCompleted = false;
  const [rows] = await connection.execute<any[]>(
    `SELECT games.*, series.id AS series_id, series.wins_required, series.entry1_wins, series.entry2_wins,
            rounds.id AS round_id, rounds.round_number, groups.id AS group_id,
            phases.id AS phase_id, phases.format, phases.phase_order, phases.status AS phase_status
     FROM tournament_games games
     JOIN tournament_series series ON series.id = games.series_id
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     WHERE games.id = ? AND phases.tournament_id = ? FOR UPDATE`,
    [gameId, tournamentId]
  );
  if (!rows.length) throw new Error('Tournament game not found');
  const game = rows[0];
  if (game.status === 'completed') throw new Error('Tournament game result is already recorded');
  // The games of a prepared phase already exist, but its pairings can still
  // change (a qualifier may withdraw) until an organizer starts it.
  if (game.phase_status === 'ready') throw new PhaseNotStartedError();
  if (![game.entry1_id, game.entry2_id].includes(winnerEntryId)) throw new Error('Winner is not part of this game');
  if (metadata) {
    await connection.execute(
      `UPDATE tournament_games
       SET map = ?, winner_faction = ?, loser_faction = ?, winner_side = ?
       WHERE id = ?`,
      [metadata.map, metadata.winnerFaction, metadata.loserFaction, metadata.winnerSide, gameId]
    );
  }
  const loserEntryId = winnerEntryId === game.entry1_id ? game.entry2_id : game.entry1_id;
  await connection.execute(
    `UPDATE tournament_games
     SET winner_entry_id = ?, loser_entry_id = ?, match_id = ?, status = 'completed',
         organizer_action = ?, played_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [winnerEntryId, loserEntryId, matchId || null, organizerAction || null, gameId]
  );
  if (confirmation) {
    // The confidence-one form is submitted by either participant. Preserve
    // the author's feedback on that participant's side of the game rather
    // than treating every report as the winner's report.
    const confirmationColumn = confirmation.entryId === winnerEntryId
      ? 'winner'
      : confirmation.entryId === loserEntryId
        ? 'loser'
        : null;
    if (confirmationColumn) {
      await connection.execute(
        `UPDATE tournament_games
         SET ${confirmationColumn}_comments = ?, ${confirmationColumn}_rating = ?,
             confirmation_status = 'reported'
         WHERE id = ?`,
        [confirmation.comments || null, confirmation.rating, gameId]
      );
    }
  }
  const winColumn = winnerEntryId === game.entry1_id ? 'entry1_wins' : 'entry2_wins';
  if (organizerAction) {
    // An administrative award resolves the series without fabricating the
    // unplayed games required by its best-of format. The series score is the
    // authoritative competition result; this marked game is audit evidence
    // and is deliberately excluded from game-percentage tiebreakers.
    await connection.execute(
      `UPDATE tournament_series
       SET ${winColumn} = wins_required, status = 'in_progress',
           started_at = COALESCE(started_at, CURRENT_TIMESTAMP)
       WHERE id = ?`,
      [game.series_id]
    );
  } else {
    await connection.execute(
      `UPDATE tournament_series SET ${winColumn} = ${winColumn} + 1, status = 'in_progress', started_at = COALESCE(started_at, CURRENT_TIMESTAMP) WHERE id = ?`,
      [game.series_id]
    );
  }
  const [seriesRows] = await connection.execute<any[]>(`SELECT * FROM tournament_series WHERE id = ?`, [game.series_id]);
  const series = seriesRows[0];
  const winnerWins = winnerEntryId === game.entry1_id ? series.entry1_wins : series.entry2_wins;
  if (Number(winnerWins) >= Number(series.wins_required)) {
    seriesCompleted = true;
    await connection.execute(
      `UPDATE tournament_series SET status = 'completed', winner_entry_id = ?, loser_entry_id = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [winnerEntryId, loserEntryId, game.series_id]
    );
    const [scoringRows] = await connection.execute<any[]>(
      `SELECT scoring.win_points, scoring.loss_points FROM tournament_phase_scoring scoring WHERE scoring.phase_id = ?`,
      [game.phase_id]
    );
    const scoring = scoringRows[0] || { win_points: 1, loss_points: 0 };
    await connection.execute(
      `UPDATE tournament_phase_standings SET matches_played = matches_played + 1, wins = wins + 1, points = points + ? WHERE group_id = ? AND entry_id = ?`,
      [scoring.win_points, game.group_id, winnerEntryId]
    );
    await connection.execute(
      `UPDATE tournament_phase_standings SET matches_played = matches_played + 1, losses = losses + 1, points = points + ? WHERE group_id = ? AND entry_id = ?`,
      [scoring.loss_points, game.group_id, loserEntryId]
    );
    await connection.execute(
      `UPDATE tournament_series_slots SET resolved_entry_id = ?, resolved_at = CURRENT_TIMESTAMP WHERE source_series_id = ? AND source_outcome = 'winner'`,
      [winnerEntryId, game.series_id]
    );
    await connection.execute(
      `UPDATE tournament_series_slots SET resolved_entry_id = ?, resolved_at = CURRENT_TIMESTAMP WHERE source_series_id = ? AND source_outcome = 'loser'`,
      [loserEntryId, game.series_id]
    );
    const [readyRows] = await connection.execute<any[]>(
      `SELECT target.id,
              MAX(CASE WHEN slots.slot_number = 1 THEN slots.resolved_entry_id END) AS entry1_id,
              MAX(CASE WHEN slots.slot_number = 2 THEN slots.resolved_entry_id END) AS entry2_id
       FROM tournament_series target JOIN tournament_series_slots slots ON slots.series_id = target.id
       WHERE target.status = 'pending' AND EXISTS (SELECT 1 FROM tournament_series_slots source WHERE source.series_id = target.id AND source.source_series_id = ?)
       GROUP BY target.id`,
      [game.series_id]
    );
    for (const ready of readyRows) {
      if (!ready.entry1_id || !ready.entry2_id) continue;
      await connection.execute(`UPDATE tournament_series SET status = 'ready' WHERE id = ?`, [ready.id]);
      await connection.execute(
        `INSERT IGNORE INTO tournament_games (id, series_id, game_number, entry1_id, entry2_id, status) VALUES (?, ?, 1, ?, ?, 'pending')`,
        [randomUUID(), ready.id, ready.entry1_id, ready.entry2_id]
      );
    }
  } else {
    await connection.execute(
      `INSERT INTO tournament_games (id, series_id, game_number, entry1_id, entry2_id, status)
       SELECT ?, id, ? , ?, ?, 'pending' FROM tournament_series WHERE id = ?`,
      [randomUUID(), Number(game.game_number) + 1, game.entry1_id, game.entry2_id, game.series_id]
    );
  }

  if (seriesCompleted) await finishRoundIfResolved(connection, game, outcome);
  return seriesCompleted;
}

/**
 * Write the final results and mark the tournament finished after its last
 * phase completed. Idempotent: results are upserted and finishing an already
 * finished tournament is harmless, so the organizer's advance action can run
 * it again to recover from an earlier failure (audit findings 3–4, plan
 * item 1).
 */
export async function finalizeTournamentFromPhase(tournamentId: string, completedPhaseId: string): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [finalRows] = await connection.execute<any[]>(
      `SELECT standings.entry_id, standings.rank_position, groups.id AS group_id
       FROM tournament_phase_standings standings
       JOIN tournament_phase_groups groups ON groups.id = standings.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.id = ? ORDER BY groups.group_order, standings.rank_position`,
      [completedPhaseId]
    );
    const [bronzeRows] = await connection.execute<any[]>(
      `SELECT COUNT(*) AS count FROM tournament_series series
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       WHERE groups.phase_id = ? AND series.series_role = 'third_place'`,
      [completedPhaseId]
    );
    const hasThirdPlace = Number(bronzeRows[0].count) === 1;
    for (const row of finalRows) {
      await connection.execute(
        `INSERT INTO tournament_results (tournament_id, entry_id, placement, placement_label, is_champion, determined_by_group_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE placement = VALUES(placement), placement_label = VALUES(placement_label), is_champion = VALUES(is_champion)`,
        [tournamentId, row.entry_id, row.rank_position,
          row.rank_position === 1 ? 'Champion' : row.rank_position === 2 ? 'Runner-up' : hasThirdPlace && row.rank_position === 3 ? 'Third place' : null,
          row.rank_position === 1 ? 1 : 0, row.group_id]
      );
    }
    await connection.execute(`UPDATE tournaments SET status = 'finished', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP) WHERE id = ?`, [tournamentId]);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Post-commit work after a game result: standings and phase notifications,
 * next-phase compilation, and tournament completion when there is no next
 * phase. Runs outside the result transaction; the recorded result is already
 * durable, so a failure here must not undo or repeat it. Callers that
 * integrate replays audit such failures; the organizer's advance action is
 * the recovery path.
 */
export async function runPhaseGameResultFollowUp(
  tournamentId: string,
  outcome: ProgressionOutcome
): Promise<{ phaseCompleted: boolean; tournamentCompleted: boolean }> {
  let tournamentCompleted = false;
  for (const roundId of outcome.completedRoundIds) await notifyRoundStandings(tournamentId, roundId);
  if (outcome.completedPhaseId) {
    await notifyPhaseCompleted(tournamentId, outcome.completedPhaseId);
    const hasNext = await compileNextPhaseCompetition(tournamentId, outcome.completedPhaseId);
    if (!hasNext) {
      await finalizeTournamentFromPhase(tournamentId, outcome.completedPhaseId);
      tournamentCompleted = true;
      await notifyTournamentFinished(tournamentId);
    } else {
      // The new phase may have started with byes only, or be complete already.
      tournamentCompleted = (await settleTournamentWithdrawals(tournamentId)).tournamentCompleted;
    }
  }
  return { phaseCompleted: outcome.completedPhaseId !== null, tournamentCompleted };
}

/**
 * Settle withdrawn entries in a transaction of its own and run the follow-up.
 * Used when a phase starts, which can expose series of entries that withdrew
 * while it was only prepared.
 */
export async function settleTournamentWithdrawals(
  tournamentId: string
): Promise<{ phaseCompleted: boolean; tournamentCompleted: boolean }> {
  const outcome: ProgressionOutcome = { completedRoundIds: [], completedPhaseId: null };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(`SELECT id FROM tournaments WHERE id = ? FOR UPDATE`, [tournamentId]);
    await settleWithdrawnEntries(connection, tournamentId, outcome);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  return runPhaseGameResultFollowUp(tournamentId, outcome);
}

/**
 * Record one game and atomically progress its series, round, group, and
 * phase in a transaction of its own, then run the post-commit follow-up.
 * Used by organizer and admin actions; replay integration composes the two
 * steps itself inside a wider transaction (replayResultService).
 */
export async function recordPhaseGameResult(
  tournamentId: string,
  gameId: string,
  winnerEntryId: string,
  matchId?: string | null,
  organizerAction?: OrganizerAction,
  metadata?: PhaseGameResultMetadata | null,
  confirmation?: PhaseGameConfirmation | null
): Promise<{ seriesCompleted: boolean; phaseCompleted: boolean; tournamentCompleted: boolean }> {
  const connection = await pool.getConnection();
  let outcome: PhaseGameResultOutcome;
  try {
    await connection.beginTransaction();
    outcome = await recordPhaseGameResultInTransaction(
      connection, tournamentId, gameId, winnerEntryId, matchId, organizerAction, metadata, confirmation
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  const followUp = await runPhaseGameResultFollowUp(tournamentId, outcome);
  return { seriesCompleted: outcome.seriesCompleted, ...followUp };
}

/**
 * Refresh the current group's phase-local percentages and ordering without
 * progressing rounds or sending notifications. Completed groups are immutable
 * because their ranks may already have selected entries for another phase.
 */
export async function recalculateGroupStandings(tournamentId: string, groupId: string): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(`SELECT id FROM tournaments WHERE id = ? FOR UPDATE`, [tournamentId]);
    const [groups] = await connection.execute<any[]>(
      `SELECT g.status, p.status AS phase_status, p.format
       FROM tournament_phase_groups g JOIN tournament_phases p ON p.id = g.phase_id
       WHERE g.id = ? AND p.tournament_id = ? FOR UPDATE`,
      [groupId, tournamentId]
    );
    const group = groups[0];
    if (!group) throw new Error('Group not found');
    if (group.status !== 'in_progress' || group.phase_status !== 'in_progress'
      || !['swiss', 'round_robin'].includes(group.format)) {
      throw new Error('Only active Swiss or league groups can be recalculated');
    }
    await recalculateTiebreakers(connection, groupId);
    await rankGroup(connection, groupId, false);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
