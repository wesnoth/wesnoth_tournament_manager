import { Router } from 'express';
import { notifyTournamentFinished, publishGroupStandings } from '../services/tournamentPhaseDiscordService.js';
import { v4 as uuidv4 } from 'uuid';
import { authMiddleware, streamerMiddleware, type AuthRequest } from '../middleware/auth.js';
import { isTournamentOrganizer } from '../services/tournamentAuthorizationService.js';
import { checkUserIsForumModerator } from '../services/phpbbAuth.js';
import { validateTournamentFormat } from '../tournament-engine/formatValidator.js';
import { generateAdvancementRules } from '../tournament-engine/advancementGenerator.js';
import { findDirectPassPlacement, rebalanceRoundOneDirectPasses } from '../tournament-engine/directPassPlacement.js';
import { eliminationRoundsToPlay } from '../tournament-engine/pairingAlgorithms.js';
import { FormatConflictError, getTournamentFormat, saveTournamentFormat } from '../tournament-engine/formatService.js';
import type { TournamentFormatDefinition } from '../tournament-engine/types.js';
import { pool, query } from '../config/database.js';
import {
  finalizeTournamentFromPhase,
  PhaseNotStartedError,
  orientPhaseGameMetadata,
  phaseGameDisplayMetadata,
  recordPhaseGameResult,
  recalculateGroupStandings,
  settleTournamentWithdrawals,
} from '../tournament-engine/competitionProgression.js';
import { integrateReplayResult, ReplayAlreadyIntegratedError, ReplayResultDataError } from '../services/replayResultService.js';
import {
  compileNextPhaseCompetition,
  preparePhaseCompetition,
  startPhaseCompetition,
  startReadyPhase,
} from '../tournament-engine/competitionCompiler.js';
import {
  previewWithdrawal,
  withdrawableEntryIds,
  withdrawEntry,
  WithdrawalConflictError,
  WithdrawalEntryNotFoundError,
} from '../tournament-engine/entryWithdrawal.js';
import { forumTopicUrl, tournamentGameName } from '../tournament-engine/forumTopic.js';
import { getUserAgent, getUserIP, logAuditEvent } from '../middleware/audit.js';
import { clientErrorMessage, DomainError, isClientSafeError } from '../utils/clientError.js';
import { globalRecalculationMiddleware } from '../services/systemPauseService.js';
import {
  linkReplayByServerGame,
  linkReplayByUrl,
  listReplayCandidates,
  REPLAY_CANDIDATE_DAYS,
  ManualReplayLinkConflictError,
  ManualReplayLinkForbiddenError,
  ManualReplayLinkNotFoundError,
} from '../services/manualReplayLinkService.js';

const router = Router();

router.post('/format/preview-advancement', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { definition, source_phase_id: sourcePhaseId, target_phase_id: targetPhaseId } = req.body || {};
    if (!definition || !Array.isArray(definition.phases)) {
      return res.status(400).json({ error: 'A phase format definition is required' });
    }
    const source = definition.phases.find((phase: any) => phase.id === sourcePhaseId);
    const target = definition.phases.find((phase: any) => phase.id === targetPhaseId);
    if (!source || !target) return res.status(400).json({ error: 'Source and target phases must exist in the definition' });
    const generated = generateAdvancementRules(source, target);
    return res.json({
      rules: generated.rules.map(rule => ({ ...rule, id: uuidv4() })),
      same_source_first_round_pairs: generated.sameSourceFirstRoundPairs,
      target_groups: generated.targetGroups,
    });
  } catch (error: any) {
    return res.status(400).json({ error: clientErrorMessage(error, 'Could not generate advancement mappings') });
  }
});

router.put('/:id/direct-pass/:entityType/:entityId', authMiddleware, async (req: AuthRequest, res) => {
  const { id: tournamentId, entityType, entityId } = req.params;
  const connection = await pool.getConnection();
  let transactionOpen = false;
  try {
    if (!['participant', 'team'].includes(entityType)) return res.status(400).json({ error: 'Unsupported direct-pass entity type' });
    if (!(await isTournamentOrganizer(tournamentId, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can assign direct passes' });
    }
    await connection.beginTransaction();
    transactionOpen = true;
    const [tournaments] = await connection.execute<any[]>(
      `SELECT tournament_mode, competition_model_version, status FROM tournaments WHERE id = ? FOR UPDATE`,
      [tournamentId]
    );
    if (!tournaments.length) return res.status(404).json({ error: 'Tournament not found' });
    const tournament = tournaments[0];
    if (Number(tournament.competition_model_version) !== 2) return res.status(409).json({ error: 'Direct passes require the phase engine' });
    if (!['registration_open', 'registration_closed'].includes(tournament.status)) {
      return res.status(409).json({ error: 'Direct passes can only be edited before preparation' });
    }
    const isTeam = entityType === 'team';
    if ((tournament.tournament_mode === 'team') !== isTeam) {
      return res.status(400).json({ error: 'Direct-pass entity type does not match tournament mode' });
    }
    const entityTable = isTeam ? 'tournament_teams' : 'tournament_participants';
    const entityColumn = 'id';
    const [entities] = await connection.execute<any[]>(
      isTeam
        ? `SELECT teams.id, teams.direct_group_id, teams.direct_round_number,
                  teams.direct_series_position, teams.direct_slot_number FROM tournament_teams teams
           WHERE teams.id = ? AND teams.tournament_id = ? AND teams.status = 'active'
             AND (SELECT COUNT(*) FROM tournament_participants members
                  WHERE members.team_id = teams.id AND members.participation_status = 'accepted') = 2 FOR UPDATE`
        : `SELECT id, direct_group_id, direct_round_number, direct_series_position, direct_slot_number
           FROM tournament_participants WHERE id = ? AND tournament_id = ?
             AND participation_status = 'accepted' AND team_id IS NULL FOR UPDATE`,
      [entityId, tournamentId]
    );
    if (!entities.length) return res.status(404).json({ error: 'Eligible tournament participant/team not found' });

    const { group_id: groupId = null, round_number: roundNumber = null,
      series_position: requestedSeriesPosition = null, slot_number: requestedSlotNumber = null, note = null } = req.body || {};
    if (note != null && (typeof note !== 'string' || note.length > 500)) {
      return res.status(400).json({ error: 'Direct-pass note must be 500 characters or fewer' });
    }
    const hasManualPosition = requestedSeriesPosition != null || requestedSlotNumber != null;
    if (hasManualPosition && (requestedSeriesPosition == null || requestedSlotNumber == null || roundNumber == null)) {
      return res.status(400).json({ error: 'Round, series position, and slot must be set together when specifying a manual position' });
    }
    if (!groupId) {
      if (roundNumber != null || hasManualPosition || note) return res.status(400).json({ error: 'Clear the placement and note when removing a direct pass' });
      await connection.execute(`UPDATE ${entityTable} SET direct_group_id = NULL, direct_round_number = NULL, direct_series_position = NULL, direct_slot_number = NULL, direct_pass_note = NULL WHERE ${entityColumn} = ?`, [entityId]);
      await connection.commit();
      transactionOpen = false;
      await logAuditEvent({
        event_type: 'DIRECT_PASS_UPDATED', user_id: req.userId!, ip_address: getUserIP(req),
        user_agent: getUserAgent(req), details: { tournament_id: tournamentId, entity_type: entityType, entity_id: entityId, target_group_id: null },
      });
      return res.json({ message: 'Direct pass removed' });
    }

    const [groups] = await connection.execute<any[]>(
      `SELECT groups.id, groups.direct_advancement_slots, phases.id AS phase_id, phases.phase_order, phases.format
       FROM tournament_phase_groups groups
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE groups.id = ? AND phases.tournament_id = ? FOR UPDATE`,
      [groupId, tournamentId]
    );
    if (!groups.length || Number(groups[0].phase_order) <= 1) return res.status(400).json({ error: 'Direct passes must target a group in a later phase' });
    const target = groups[0];
    const capacity = Number(target.direct_advancement_slots || 0);
    if (capacity < 1) return res.status(409).json({ error: 'This group has no reserved direct-pass capacity' });
    if (target.format !== 'single_elimination' && (roundNumber != null || hasManualPosition)) {
      return res.status(400).json({ error: 'Round-specific placement is only available for elimination brackets' });
    }
    let seriesPosition: number | null = null;
    let slotNumber: number | null = null;
    let mappingMoves: Array<{ id: string; from_seed: number; to_seed: number }> = [];
    if (target.format === 'single_elimination') {
      if (!Number.isInteger(roundNumber) || Number(roundNumber) < 1) {
        return res.status(400).json({ error: 'Choose the elimination round for this direct pass' });
      }
      if (hasManualPosition && (!Number.isInteger(requestedSeriesPosition) || Number(requestedSeriesPosition) < 1
        || ![1, 2].includes(Number(requestedSlotNumber)))) {
        return res.status(400).json({ error: 'Invalid elimination round position' });
      }
      const [bracketRows] = await connection.execute<any[]>(
        `SELECT settings.bracket_size,
                (SELECT COUNT(*) FROM tournament_advancement_rules rules WHERE rules.target_group_id = groups.id) AS mapped_count,
                (SELECT MAX(rules.source_rank) FROM tournament_advancement_rules rules WHERE rules.source_group_id = groups.id) AS qualifier_count
         FROM tournament_phase_groups groups
         LEFT JOIN tournament_elimination_settings settings ON settings.phase_id = groups.phase_id
         WHERE groups.id = ?`, [groupId]
      );
      const configuredSize = Number(bracketRows[0]?.bracket_size || 0);
      const minimumSize = Math.max(2, configuredSize || Number(bracketRows[0]?.mapped_count || 0) + capacity);
      const bracketSize = 2 ** Math.ceil(Math.log2(minimumSize));
      // A bracket feeding a later phase is cut before its final, so a pass
      // cannot target a round the compiler will not create.
      const roundCount = eliminationRoundsToPlay(bracketSize, bracketRows[0]?.qualifier_count);
      if (Number(roundNumber) > roundCount) {
        return res.status(400).json({ error: 'The selected round is outside the configured elimination bracket' });
      }
      const [existingPlacements] = await connection.execute<any[]>(
        `SELECT id, direct_round_number AS round_number, direct_series_position AS series_position,
                direct_slot_number AS slot_number
         FROM ${entityTable} WHERE direct_group_id = ? AND ${entityColumn} <> ?
           AND direct_round_number IS NOT NULL`, [groupId, entityId]);
      const [mappedSeedRows] = await connection.execute<any[]>(
        `SELECT id, source_rank, target_seed FROM tournament_advancement_rules WHERE target_group_id = ?`, [groupId]);
      const mappedSeeds = new Set(mappedSeedRows.map((row: any) => Number(row.target_seed)));
      const currentPlacement = entities[0].direct_group_id === groupId
        && Number(entities[0].direct_round_number) === Number(roundNumber)
        && entities[0].direct_series_position && entities[0].direct_slot_number
        ? { series_position: Number(entities[0].direct_series_position), slot_number: Number(entities[0].direct_slot_number) }
        : undefined;
      const available = findDirectPassPlacement(
        bracketSize,
        Number(roundNumber),
        mappedSeeds,
        existingPlacements,
        hasManualPosition ? { series_position: Number(requestedSeriesPosition), slot_number: Number(requestedSlotNumber) } : currentPlacement,
      );
      if (!available) {
        return res.status(409).json({
          error: `No position is available in round ${roundNumber} without bypassing mapped qualifiers or overlapping another direct pass. Choose another round.`,
        });
      }
      seriesPosition = available.series_position;
      slotNumber = available.slot_number;
      mappingMoves = rebalanceRoundOneDirectPasses(bracketSize, mappedSeedRows, [...existingPlacements, available]);
    }
    const [assignedRows] = await connection.execute<any[]>(
      `SELECT COUNT(*) AS count FROM ${entityTable} WHERE direct_group_id = ? AND ${entityColumn} <> ?`,
      [groupId, entityId]
    );
    if (Number(assignedRows[0].count) >= capacity) return res.status(409).json({ error: 'All direct-pass places in this group are already assigned' });

    await connection.execute(
      `UPDATE ${entityTable}
       SET direct_group_id = ?, direct_round_number = ?, direct_series_position = ?, direct_slot_number = ?, direct_pass_note = ?
       WHERE ${entityColumn} = ?`,
      [groupId, target.format === 'single_elimination' ? roundNumber : null,
        seriesPosition, slotNumber, note?.trim() || null, entityId]
    );
    for (const move of mappingMoves) {
      await connection.execute(
        `UPDATE tournament_advancement_rules SET target_seed = ? WHERE id = ? AND target_group_id = ?`,
        [move.to_seed, move.id, groupId]
      );
    }
    await connection.commit();
    transactionOpen = false;
    await logAuditEvent({
      event_type: 'DIRECT_PASS_UPDATED', user_id: req.userId!, ip_address: getUserIP(req),
      user_agent: getUserAgent(req), details: { tournament_id: tournamentId, entity_type: entityType, entity_id: entityId, target_group_id: groupId },
    });
    return res.json({ message: 'Direct pass saved', group_id: groupId, round_number: roundNumber,
      series_position: seriesPosition, slot_number: slotNumber, adjusted_mappings: mappingMoves.length });
  } catch (error) {
    console.error('Save tournament direct pass error:', error);
    return res.status(500).json({ error: 'Failed to save direct pass' });
  } finally {
    try {
      if (transactionOpen) await connection.rollback();
    } finally {
      connection.release();
    }
  }
});

/**
 * Compile the first phase of a v2 tournament after registration is closed.
 * These compatibility paths live on the phase-engine router so the old URL
 * remains usable without reintroducing any legacy tournament-table queries.
 */
router.post('/:id/prepare', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can prepare the tournament' });
    }
    return res.json({
      message: 'Tournament phase competition prepared successfully',
      ...(await preparePhaseCompetition(req.params.id)),
    });
  } catch (error: any) {
    if (isClientSafeError(error) && (error.message === 'Tournament not found')) return res.status(404).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('must be') || error.message?.includes('does not use') || error.message?.includes('requires') || error.message?.includes('no phase') || error.message?.includes('Group'))) {
      return res.status(409).json({ error: error.message });
    }
    console.error('Prepare tournament phase competition error:', error);
    return res.status(500).json({ error: 'Failed to compile tournament phases' });
  }
});

/** Start the prepared first phase using its configured round-opening policy. */
router.post('/:id/start', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can start the tournament' });
    }
    return res.json(await startPhaseCompetition(req.params.id));
  } catch (error: any) {
    if (isClientSafeError(error) && (error.message === 'Tournament not found')) return res.status(404).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('must be') || error.message?.includes('does not use') || error.message?.includes('no first phase'))) {
      return res.status(409).json({ error: error.message });
    }
    console.error('Start tournament phase competition error:', error);
    return res.status(500).json({ error: 'Failed to start tournament' });
  }
});

const isExternalStreamUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

/** Return links for a game; links intentionally remain available after completion. */
router.get('/:id/games/:gameId/streams', async (req, res) => {
  try {
    const result = await query(
      `SELECT streams.id, streams.game_id, streams.stream_url, streams.streamer_user_id,
              streamer.nickname AS streamer_nickname, streams.created_at, streams.updated_at
       FROM tournament_game_streams streams
       JOIN tournament_games games ON games.id = streams.game_id
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN users_extension streamer ON streamer.id = streams.streamer_user_id
       WHERE phases.tournament_id = ? AND games.id = ?
       ORDER BY streams.created_at ASC`,
      [req.params.id, req.params.gameId]
    );
    return res.json({ streams: result.rows });
  } catch (error) {
    console.error('Get tournament game streams error:', error);
    return res.status(500).json({ error: 'Failed to fetch game streams' });
  }
});

/** Increment the replay counter for a completed tournament game. */
router.post('/:id/games/:gameId/replay/download-count', async (req, res) => {
  try {
    const result = await query(
      `UPDATE tournament_games games
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       SET games.replay_downloads = games.replay_downloads + 1
       WHERE games.id = ? AND phases.tournament_id = ? AND games.status = 'completed'`,
      [req.params.gameId, req.params.id],
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Completed tournament game not found' });

    const count = await query(
      'SELECT replay_downloads FROM tournament_games WHERE id = ?',
      [req.params.gameId],
    );
    return res.json({ replay_downloads: count.rows[0].replay_downloads });
  } catch (error) {
    console.error('Increment tournament game replay downloads error:', error);
    return res.status(500).json({ error: 'Failed to increment replay downloads' });
  }
});

/** Create one stream-to-game link. A broadcast covering several games uses several links. */
router.post('/:id/games/:gameId/streams', streamerMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!isExternalStreamUrl(req.body?.stream_url)) {
      return res.status(400).json({ error: 'stream_url must be a valid HTTP(S) URL' });
    }

    const gameResult = await query(
      `SELECT games.id
       FROM tournament_games games
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? AND games.id = ?
       LIMIT 1`,
      [req.params.id, req.params.gameId]
    );
    if (!gameResult.rows.length) {
      return res.status(404).json({ error: 'Tournament game not found' });
    }

    const id = uuidv4();
    await query(
      `INSERT INTO tournament_game_streams (id, game_id, streamer_user_id, stream_url)
       VALUES (?, ?, ?, ?)`,
      [id, req.params.gameId, req.userId, req.body.stream_url]
    );
    const result = await query(
      `SELECT streams.id, streams.game_id, streams.stream_url, streams.streamer_user_id,
              streamer.nickname AS streamer_nickname, streams.created_at, streams.updated_at
       FROM tournament_game_streams streams
       JOIN users_extension streamer ON streamer.id = streams.streamer_user_id
       WHERE streams.id = ?`,
      [id]
    );
    return res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Create tournament game stream error:', error);
    return res.status(500).json({ error: 'Failed to create game stream' });
  }
});

/** Update or delete only links owned by the authenticated streamer. */
router.put('/:id/games/:gameId/streams/:streamId', streamerMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!isExternalStreamUrl(req.body?.stream_url)) {
      return res.status(400).json({ error: 'stream_url must be a valid HTTP(S) URL' });
    }
    const result = await query(
      `UPDATE tournament_game_streams streams
       JOIN tournament_games games ON games.id = streams.game_id
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       SET streams.stream_url = ?
       WHERE streams.id = ? AND streams.game_id = ? AND streams.streamer_user_id = ?
         AND phases.tournament_id = ?`,
      [req.body.stream_url, req.params.streamId, req.params.gameId, req.userId, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Stream link not found' });
    return res.json({ success: true });
  } catch (error) {
    console.error('Update tournament game stream error:', error);
    return res.status(500).json({ error: 'Failed to update game stream' });
  }
});

router.delete('/:id/games/:gameId/streams/:streamId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const adminResult = await query(
      'SELECT is_admin FROM users_extension WHERE id = ?',
      [req.userId]
    );
    const isAdmin = Boolean(adminResult.rows[0]?.is_admin);
    const isOrganizer = await isTournamentOrganizer(req.params.id, req.userId!);
    const isModerator = await checkUserIsForumModerator(req.username!);
    const streamResult = await query(
      `SELECT streams.stream_url, streams.streamer_user_id,
              streamer.nickname AS streamer_owner_nickname
       FROM tournament_game_streams streams
       JOIN tournament_games games ON games.id = streams.game_id
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN users_extension streamer ON streamer.id = streams.streamer_user_id
       WHERE streams.id = ? AND streams.game_id = ? AND phases.tournament_id = ?
       LIMIT 1`,
      [req.params.streamId, req.params.gameId, req.params.id]
    );
    if (!streamResult.rows.length) return res.status(404).json({ error: 'Stream link not found' });

    const isOwner = streamResult.rows[0].streamer_user_id === req.userId;
    if (!isAdmin && !isOrganizer && !isModerator && !isOwner) {
      return res.status(403).json({ error: 'Only the stream owner, tournament organizer, moderator, or administrator can delete this link' });
    }

    const result = await query(
      `DELETE streams FROM tournament_game_streams streams
       JOIN tournament_games games ON games.id = streams.game_id
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE streams.id = ? AND streams.game_id = ?
         AND phases.tournament_id = ?`,
      [req.params.streamId, req.params.gameId, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Stream link not found' });
    await logAuditEvent({
      event_type: 'STREAM_LINK_DELETED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: {
        tournament_id: req.params.id,
        game_id: req.params.gameId,
        stream_id: req.params.streamId,
        stream_url: streamResult.rows[0].stream_url,
        stream_owner_user_id: streamResult.rows[0].streamer_user_id,
        stream_owner_nickname: streamResult.rows[0].streamer_owner_nickname,
        deleted_by_role: isAdmin ? 'admin' : isOrganizer ? 'organizer' : isModerator ? 'moderator' : 'streamer',
      },
    });
    return res.status(204).send();
  } catch (error) {
    console.error('Delete tournament game stream error:', error);
    return res.status(500).json({ error: 'Failed to delete game stream' });
  }
});

/**
 * Produce the canonical competition label for either an individual or a team.
 * Team membership is resolved at read time because entries intentionally point
 * to the stable team identity while participant replacements may change names.
 */
const competitionEntryNameSql = (userAlias: string, teamAlias: string): string => `
  CASE
    WHEN ${teamAlias}.id IS NULL THEN ${userAlias}.nickname
    ELSE CONCAT(
      ${teamAlias}.name,
      ' (',
      COALESCE((
        SELECT GROUP_CONCAT(member_user.nickname ORDER BY member.team_position, member.created_at SEPARATOR ', ')
        FROM tournament_participants member
        JOIN users_extension member_user ON member_user.id = member.user_id
        WHERE member.team_id = ${teamAlias}.id
          AND member.participation_status = 'accepted'
      ), 'No members'),
      ')'
    )
  END`;

router.post('/:id/phases/:phaseId/advance', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can compile advancement' });
    }
    const compiled = await compileNextPhaseCompetition(req.params.id, req.params.phaseId);
    // Recovery for the post-commit follow-up of a game result (audit findings
    // 3–4): when the last phase completed but finishing the tournament failed
    // after the result was committed (TOURNAMENT_PROGRESSION_FAILED), there is
    // no next phase to compile and the tournament stays in progress. Finishing
    // is idempotent, so running it here completes the tournament safely.
    let finalized = false;
    if (!compiled) {
      const tournament = await query(`SELECT status FROM tournaments WHERE id = ?`, [req.params.id]);
      if (tournament.rows[0] && tournament.rows[0].status !== 'finished') {
        await finalizeTournamentFromPhase(req.params.id, req.params.phaseId);
        finalized = true;
        await logAuditEvent({
          event_type: 'ADMIN_ACTION',
          user_id: req.userId,
          username: req.username,
          ip_address: getUserIP(req),
          user_agent: getUserAgent(req),
          details: { action: 'TOURNAMENT_FINALIZED_BY_ADVANCE', tournament_id: req.params.id, phase_id: req.params.phaseId },
        });
        await notifyTournamentFinished(req.params.id);
      }
    } else {
      // The compiled phase may have started with byes only after withdrawals.
      await settleTournamentWithdrawals(req.params.id);
    }
    return res.json({ compiled, finalized });
  } catch (error: any) {
    return res.status(409).json({ error: clientErrorMessage(error, 'Failed to compile advancement', 'Compile tournament advancement error') });
  }
});

/** Group actions never advance competition or modify another group's standings. */
router.post('/:id/groups/:groupId/recalculate-tiebreakers', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can recalculate standings' });
    }
    await recalculateGroupStandings(req.params.id, req.params.groupId);
    return res.json({ recalculated: true });
  } catch (error: any) {
    return res.status(409).json({ error: clientErrorMessage(error, 'Failed to recalculate standings') });
  }
});

router.post('/:id/groups/:groupId/notify-results', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can notify results' });
    }
    const group = await query(
      `SELECT g.id FROM tournament_phase_groups g JOIN tournament_phases p ON p.id = g.phase_id
       WHERE g.id = ? AND p.tournament_id = ? AND g.status IN ('in_progress', 'completed')
         AND p.format IN ('swiss', 'round_robin')`,
      [req.params.groupId, req.params.id]
    );
    if (!group.rows.length) return res.status(409).json({ error: 'Group results are not available' });
    const delivered = await publishGroupStandings(req.params.id, req.params.groupId);
    if (!delivered) return res.status(502).json({ error: 'Discord notification could not be delivered; check the tournament Discord thread' });
    return res.json({ notified: true });
  } catch (error) {
    console.error('Notify group results error:', error);
    return res.status(502).json({ error: 'Failed to send group results to Discord' });
  }
});

router.get('/:id/game-identity', async (req, res) => {
  const result = await query(`SELECT name, forum_topic_id FROM tournaments WHERE id = ?`, [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'Tournament not found' });
  const tournament = result.rows[0];
  return res.json({
    forum_topic_id: tournament.forum_topic_id,
    forum_topic_url: forumTopicUrl(tournament.forum_topic_id),
    wesnoth_game_name: tournamentGameName(tournament.forum_topic_id, tournament.name),
  });
});

router.post('/:id/phases/:phaseId/start', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can start a phase' });
    }
    const started = await startReadyPhase(req.params.id, req.params.phaseId);
    // Entries may have withdrawn while the phase was only prepared. The phase
    // is already started, so a failure here is logged instead of reported as a
    // failed start; the next result or withdrawal settles them again.
    await settleTournamentWithdrawals(req.params.id)
      .catch(error => console.error('Settle withdrawals after phase start error:', error));
    return res.json(started);
  } catch (error: any) {
    if (isClientSafeError(error) && (error.message?.includes('not found'))) return res.status(404).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('ready') || error.message?.includes('Earlier'))) return res.status(409).json({ error: error.message });
    console.error('Start tournament phase error:', error);
    return res.status(500).json({ error: 'Failed to start tournament phase' });
  }
});

router.post('/:id/games/:gameId/result', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can record a phase game result' });
    }
    if (typeof req.body.winner_entry_id !== 'string') {
      return res.status(400).json({ error: 'winner_entry_id is required' });
    }
    return res.json(await recordPhaseGameResult(
      req.params.id,
      req.params.gameId,
      req.body.winner_entry_id,
      typeof req.body.match_id === 'string' ? req.body.match_id : null
    ));
  } catch (error: any) {
    if (error instanceof PhaseNotStartedError) return res.status(409).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('not found'))) return res.status(404).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('already') || error.message?.includes('not part'))) return res.status(409).json({ error: error.message });
    console.error('Record phase game result error:', error);
    return res.status(500).json({ error: 'Failed to record phase game result' });
  }
});

/**
 * Recent server games of the players of a pending tournament game that could
 * be linked to it (issue #6). Read-only and informational: the link endpoint
 * re-validates the chosen game. Same audience as the link endpoint.
 */
router.get('/:id/games/:gameId/replay-candidates', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const candidates = await listReplayCandidates({
      tournamentId: req.params.id,
      tournamentGameId: req.params.gameId,
      userId: req.userId!,
    });
    return res.json({ days: REPLAY_CANDIDATE_DAYS, candidates });
  } catch (error: any) {
    if (error instanceof ManualReplayLinkForbiddenError) return res.status(403).json({ error: error.message });
    if (error instanceof ManualReplayLinkNotFoundError) return res.status(404).json({ error: error.message });
    if (error instanceof ManualReplayLinkConflictError) return res.status(409).json({ error: error.message });
    console.error('List tournament replay candidates error:', error);
    return res.status(500).json({ error: 'Failed to list the replay candidates' });
  }
});

/**
 * Link a server game to a pending tournament game, either by its
 * replays.wesnoth.org URL (`replay_url`, issue #5) or by the identifiers of a
 * candidate chosen in the picker (`instance_uuid` + `game_id`, issue #6).
 * Allowed for the tournament organizers and the players of the game; all
 * validation lives in manualReplayLinkService and is identical for both.
 * Blocked during a global recalculation because associating an existing
 * ranked match records a result immediately.
 */
router.post('/:id/games/:gameId/link-replay', authMiddleware, globalRecalculationMiddleware, async (req: AuthRequest, res) => {
  try {
    const bySelection = req.body?.instance_uuid !== undefined;
    const base = { tournamentId: req.params.id, tournamentGameId: req.params.gameId, userId: req.userId! };
    const result = bySelection
      ? await linkReplayByServerGame({ ...base, instanceUuid: req.body.instance_uuid, gameId: req.body.game_id })
      : await linkReplayByUrl({ ...base, replayUrl: req.body?.replay_url });
    await logAuditEvent({
      event_type: 'TOURNAMENT_REPLAY_LINK_REQUESTED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: {
        tournament_id: req.params.id,
        tournament_game_id: req.params.gameId,
        replay_id: result.replayId,
        link_source: bySelection ? 'picker' : 'url',
        replay_url: bySelection ? null : String(req.body?.replay_url || '').slice(0, 1000),
        server_game: bySelection ? `${String(req.body.instance_uuid).slice(0, 36)}:${String(req.body.game_id).slice(0, 12)}` : null,
        outcome: result.status,
        match_id: result.matchId ?? null,
      },
    });
    return res.json({
      success: true,
      status: result.status,
      replay_id: result.replayId,
      game_name: result.gameName,
      match_id: result.matchId ?? null,
    });
  } catch (error: any) {
    if (error instanceof ManualReplayLinkForbiddenError) return res.status(403).json({ error: error.message });
    if (error instanceof ManualReplayLinkNotFoundError) return res.status(404).json({ error: error.message });
    if (error instanceof ManualReplayLinkConflictError) return res.status(409).json({ error: error.message });
    if (error instanceof DomainError) return res.status(400).json({ error: error.message });
    // Errors thrown by the shared result recorder (already recorded, ...).
    if (isClientSafeError(error)) return res.status(409).json({ error: error.message });
    console.error('Link tournament replay error:', error);
    return res.status(500).json({ error: 'Failed to link the replay' });
  }
});

/** Resolve or discard a confidence-one replay as the tournament organizer. */
router.post('/:id/games/:gameId/replay-decision', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can decide a tournament replay' });
    }
    const { action, replay_id: replayId, winner_entry_id: winnerEntryId } = req.body || {};
    if (!['resolve', 'discard'].includes(action)) {
      return res.status(400).json({ error: 'action must be resolve or discard' });
    }
    if (action === 'resolve' && typeof winnerEntryId !== 'string') {
      return res.status(400).json({ error: 'winner_entry_id is required when resolving a replay' });
    }

    const replayResult = await query(
      `SELECT replays.id AS replay_id, replays.parse_status, replays.integration_confidence,
              replays.parse_summary, tournament.tournament_mode,
              games.id AS game_id, games.status AS game_status, games.winner_entry_id AS recorded_winner_entry_id,
              games.entry1_id, games.entry2_id
       FROM replays
       JOIN tournament_games games ON games.id = replays.tournament_game_id
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN tournaments tournament ON tournament.id = phases.tournament_id
       WHERE replays.id = ? AND games.id = ? AND phases.tournament_id = ?
         AND replays.integration_confidence = 1 AND replays.deleted_at IS NULL
       LIMIT 1`,
      [replayId, req.params.gameId, req.params.id]
    );
    const replay = replayResult.rows?.[0];
    if (!replay) return res.status(404).json({ error: 'Confidence-one tournament replay not found' });
    if (!['parsed', 'due'].includes(replay.parse_status)) {
      return res.status(409).json({ error: 'Replay is no longer awaiting an organizer decision' });
    }

    if (action === 'discard') {
      await query(
        `UPDATE replays SET parse_status = 'rejected', need_integration = 0, updated_at = NOW() WHERE id = ?`,
        [replay.replay_id]
      );
      return res.json({ success: true, action });
    }

    // A ranked result creates a global match and changes ELO, so it is left
    // to the players' confirmation or a site administrator. Only unranked
    // individual and team tournaments allow an organizer resolution, and an
    // unknown mode is treated as ranked so ELO is never touched by mistake.
    if (!['unranked', 'team'].includes(replay.tournament_mode)) {
      return res.status(409).json({ error: 'Ranked tournament replays must be confirmed by the players or an administrator' });
    }
    if (![replay.entry1_id, replay.entry2_id].includes(winnerEntryId)) {
      return res.status(400).json({ error: 'Winner is not part of this tournament game' });
    }
    if (replay.game_status === 'completed') {
      // The game was already recorded through another path; the replay only
      // needs closing, provided both decisions agree.
      if (replay.recorded_winner_entry_id !== winnerEntryId) {
        return res.status(409).json({ error: 'The recorded game winner differs from the organizer decision' });
      }
      await query(
        `UPDATE replays SET parse_status = 'completed', parsed = 1, need_integration = 0, updated_at = NOW() WHERE id = ?`,
        [replay.replay_id]
      );
      return res.json({ success: true, action, winner_entry_id: winnerEntryId });
    }

    // Same integration as a player confirmation: the game result, its map,
    // factions and winner side, and the replay completion are written in one
    // transaction. The replay metadata is oriented to the organizer's
    // winner, which may be the replay's claimed loser.
    const summary = typeof replay.parse_summary === 'string' ? JSON.parse(replay.parse_summary) : replay.parse_summary;
    const metadata = orientPhaseGameMetadata(
      phaseGameDisplayMetadata(summary),
      summary?.linkedWinnerEntryId,
      winnerEntryId
    );
    try {
      await integrateReplayResult({
        replayId: replay.replay_id,
        expectedStatus: replay.parse_status,
        match: null,
        tournament: {
          tournamentId: req.params.id,
          gameId: req.params.gameId,
          winnerEntryId,
          metadata,
        },
      });
    } catch (error) {
      if (error instanceof ReplayAlreadyIntegratedError) {
        return res.status(409).json({ error: 'Replay is no longer awaiting an organizer decision' });
      }
      if (error instanceof ReplayResultDataError) {
        // The message is a fixed domain text from the service, safe to show.
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }
    return res.json({ success: true, action, winner_entry_id: winnerEntryId });
  } catch (error: any) {
    console.error('Tournament replay decision error:', error);
    return res.status(500).json({ error: 'Failed to apply tournament replay decision' });
  }
});

/** Record the winner's report or the loser's manual confirmation/dispute for a phase game. */
router.post('/:id/games/:gameId/confirm', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { action, comments } = req.body;
    const rating = req.body.rating === undefined || req.body.rating === null ? null : Number(req.body.rating);
    if (!['report', 'confirm', 'dispute'].includes(action)) {
      return res.status(400).json({ error: 'action must be report, confirm, or dispute' });
    }
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      return res.status(400).json({ error: 'rating must be an integer between 1 and 5' });
    }
    if (comments !== undefined && comments !== null && (typeof comments !== 'string' || comments.length > 500)) {
      return res.status(400).json({ error: 'comments must not exceed 500 characters' });
    }

    const gameResult = await query(
      `SELECT games.winner_entry_id, games.loser_entry_id, games.confirmation_status,
              (SELECT replay.integration_confidence FROM replays replay
               WHERE replay.tournament_game_id = games.id AND replay.deleted_at IS NULL
               ORDER BY replay.detected_at DESC, replay.created_at DESC LIMIT 1) AS replay_confidence,
              winner_entry.participant_id AS winner_participant_id, winner_entry.team_id AS winner_team_id,
              loser_entry.participant_id AS loser_participant_id, loser_entry.team_id AS loser_team_id
       FROM tournament_games games
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN tournament_entries winner_entry ON winner_entry.id = games.winner_entry_id
       JOIN tournament_entries loser_entry ON loser_entry.id = games.loser_entry_id
       WHERE games.id = ? AND phases.tournament_id = ? AND games.status = 'completed'
       LIMIT 1`,
      [req.params.gameId, req.params.id]
    );
    if (!gameResult.rows?.length) return res.status(404).json({ error: 'Completed tournament game not found' });
    const game = gameResult.rows[0];

    const participantResult = await query(
      `SELECT 1 FROM tournament_participants
       WHERE user_id = ? AND participation_status = 'accepted'
         AND (id IN (?, ?) OR team_id IN (?, ?)) LIMIT 1`,
      [req.userId, game.winner_participant_id, game.loser_participant_id, game.winner_team_id, game.loser_team_id]
    );
    if (!participantResult.rows?.length) return res.status(403).json({ error: 'You are not a participant in this game' });

    const winnerParticipantResult = await query(
      `SELECT 1 FROM tournament_participants
       WHERE user_id = ? AND participation_status = 'accepted'
         AND (id = ? OR team_id = ?) LIMIT 1`,
      [req.userId, game.winner_participant_id, game.winner_team_id]
    );
    const loserParticipantResult = await query(
      `SELECT 1 FROM tournament_participants
       WHERE user_id = ? AND participation_status = 'accepted'
         AND (id = ? OR team_id = ?) LIMIT 1`,
      [req.userId, game.loser_participant_id, game.loser_team_id]
    );
    const isWinner = Boolean(winnerParticipantResult.rows?.length);
    const isLoser = Boolean(loserParticipantResult.rows?.length);
    if (action === 'report' && !isWinner) return res.status(403).json({ error: 'Only the winning participant can report this game' });
    if (['confirm', 'dispute'].includes(action) && !isLoser) return res.status(403).json({ error: 'Only the losing participant can confirm or dispute this game' });
    if (action === 'report' && !['unconfirmed', 'reported'].includes(game.confirmation_status)) {
      return res.status(409).json({ error: 'This game is no longer awaiting a result report' });
    }
    if (['confirm', 'dispute'].includes(action) && !['unconfirmed', 'reported'].includes(game.confirmation_status)) {
      return res.status(409).json({ error: 'This game is no longer awaiting opponent confirmation' });
    }
    if (action === 'dispute' && Number(game.replay_confidence) !== 1) {
      return res.status(409).json({ error: 'Only replay results with confidence 1 can be disputed' });
    }

    const nextStatus = action === 'report' ? 'reported' : action === 'confirm' ? 'confirmed' : 'disputed';
    const update = action === 'report'
      ? `UPDATE tournament_games SET winner_comments = ?, winner_rating = ?, confirmation_status = ? WHERE id = ?`
      : `UPDATE tournament_games SET loser_comments = ?, loser_rating = ?, confirmation_status = ? WHERE id = ?`;
    await query(update, [comments || null, rating, nextStatus, req.params.gameId]);
    return res.json({ success: true, confirmation_status: nextStatus });
  } catch (error) {
    console.error('Confirm phase game error:', error);
    return res.status(500).json({ error: 'Failed to update phase game confirmation' });
  }
});

router.post('/:id/series/:seriesId/admin-decision', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can record administrative decisions' });
    }
    const { winner_entry_id: winnerEntryId, action = 'admin_award' } = req.body;
    if (typeof winnerEntryId !== 'string') {
      return res.status(400).json({ error: 'winner_entry_id is required' });
    }
    if (!['admin_award', 'forfeit'].includes(action)) {
      return res.status(400).json({ error: 'action must be admin_award or forfeit' });
    }
    const gameResult = await query(
      `SELECT games.id
       FROM tournament_games games
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? AND series.id = ?
         AND series.status <> 'completed'
         AND games.status IN ('pending', 'in_progress')
       ORDER BY games.game_number DESC
       LIMIT 1`,
      [req.params.id, req.params.seriesId]
    );
    if (!gameResult.rows.length) {
      return res.status(409).json({ error: 'Series has no unresolved game available for an administrative decision' });
    }
    const result = await recordPhaseGameResult(
      req.params.id,
      gameResult.rows[0].id,
      winnerEntryId,
      null,
      action
    );
    await logAuditEvent({
      event_type: 'ADMIN_ACTION',
      user_id: req.userId,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: {
        action: 'TOURNAMENT_SERIES_ADMIN_DECISION',
        tournament_id: req.params.id,
        series_id: req.params.seriesId,
        winner_entry_id: winnerEntryId,
        organizer_action: action,
      },
    });
    return res.json({ ...result, organizer_action: action });
  } catch (error: any) {
    if (error instanceof PhaseNotStartedError) return res.status(409).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('not found'))) return res.status(404).json({ error: error.message });
    if (isClientSafeError(error) && (error.message?.includes('already') || error.message?.includes('not part'))) {
      return res.status(409).json({ error: error.message });
    }
    console.error('Record phase administrative decision error:', error);
    return res.status(500).json({ error: 'Failed to record administrative decision' });
  }
});

/** Consequences of a withdrawal and possible substitutes, for the organizer's dialog. */
router.get('/:id/entries/:entryId/withdrawal', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can withdraw entries' });
    }
    return res.json(await previewWithdrawal(req.params.id, req.params.entryId));
  } catch (error) {
    if (error instanceof WithdrawalEntryNotFoundError) return res.status(404).json({ error: error.message });
    console.error('Preview tournament withdrawal error:', error);
    return res.status(500).json({ error: 'Failed to load the withdrawal details' });
  }
});

router.post('/:id/entries/:entryId/withdrawal', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can withdraw entries' });
    }
    const replacement = req.body?.replacement_entry_id;
    if (replacement !== undefined && replacement !== null && typeof replacement !== 'string') {
      return res.status(400).json({ error: 'replacement_entry_id must be an entry id or null' });
    }
    const result = await withdrawEntry(req.params.id, req.params.entryId, replacement);
    await logAuditEvent({
      event_type: 'ADMIN_ACTION',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: {
        action: 'TOURNAMENT_ENTRY_WITHDRAWN',
        tournament_id: req.params.id,
        entry_id: req.params.entryId,
        ...result,
      },
    });
    return res.json(result);
  } catch (error) {
    if (error instanceof WithdrawalEntryNotFoundError) return res.status(404).json({ error: error.message });
    if (error instanceof WithdrawalConflictError) return res.status(409).json({ error: error.message, reason: error.reason });
    console.error('Withdraw tournament entry error:', error);
    return res.status(500).json({ error: 'Failed to withdraw the entry' });
  }
});

router.post('/:id/format/validate', authMiddleware, async (req: AuthRequest, res) => {
  if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
    return res.status(403).json({ error: 'Only tournament organizers can validate the format' });
  }
  return res.json(validateTournamentFormat(req.body as TournamentFormatDefinition));
});

router.put('/:id/format', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!(await isTournamentOrganizer(req.params.id, req.userId!))) {
      return res.status(403).json({ error: 'Only tournament organizers can update the format' });
    }
    await saveTournamentFormat(req.params.id, req.body as TournamentFormatDefinition);
    return res.json({ message: 'Tournament format saved', format: await getTournamentFormat(req.params.id) });
  } catch (error: any) {
    if (error.issues) return res.status(400).json({ error: error.message, issues: error.issues });
    if (isClientSafeError(error) && (error.message === 'Tournament not found')) return res.status(404).json({ error: error.message });
    if (error instanceof FormatConflictError) return res.status(409).json({ error: error.message });
    console.error('Save tournament competition format error:', error);
    return res.status(500).json({ error: 'Failed to save tournament format' });
  }
});

router.get('/:id/format', async (req, res) => {
  try {
    const tournament = await query('SELECT id FROM tournaments WHERE id = ?', [req.params.id]);
    if (tournament.rows.length === 0) return res.status(404).json({ error: 'Tournament not found' });
    return res.json(await getTournamentFormat(req.params.id));
  } catch (error) {
    console.error('Get tournament competition format error:', error);
    return res.status(500).json({ error: 'Failed to fetch tournament format' });
  }
});

router.get('/:id/competition', async (req, res) => {
  try {
    const result = await query(
      `SELECT p.id AS phase_id, p.phase_order, p.name AS phase_name, p.format, p.status AS phase_status,
              p.default_best_of,
              g.id AS group_id, g.group_order, g.name AS group_name, g.status AS group_status,
              g.direct_advancement_slots,
              COUNT(DISTINCT pe.entry_id) AS entry_count,
              (SELECT COUNT(*) FROM tournament_advancement_rules ar WHERE ar.target_group_id = g.id) AS planned_entry_count,
              (SELECT MAX(ar.source_rank) FROM tournament_advancement_rules ar WHERE ar.source_group_id = g.id) AS qualifier_count,
              COUNT(DISTINCT r.id) AS round_count,
              COUNT(DISTINCT s.id) AS series_count,
              COALESCE(
                (SELECT es.bracket_size FROM tournament_elimination_settings es WHERE es.phase_id = p.id LIMIT 1),
                (SELECT MAX(ar.target_seed) FROM tournament_advancement_rules ar WHERE ar.target_group_id = g.id),
                0
              ) AS bracket_size
       FROM tournament_phases p
       LEFT JOIN tournament_phase_groups g ON g.phase_id = p.id
       LEFT JOIN tournament_phase_entries pe ON pe.group_id = g.id
       LEFT JOIN tournament_phase_rounds r ON r.group_id = g.id
       LEFT JOIN tournament_series s ON s.round_id = r.id
       WHERE p.tournament_id = ?
       GROUP BY p.id, p.phase_order, p.name, p.format, p.status, p.default_best_of,
                g.id, g.group_order, g.name, g.status, g.direct_advancement_slots
       ORDER BY p.phase_order, g.group_order`,
      [req.params.id]
    );
    const passes = await query(
      `SELECT groups.id AS group_id, assignments.direct_round_number AS round_number,
              assignments.direct_series_position AS series_position, assignments.direct_slot_number AS slot_number,
              entries.id AS entry_id, users.id AS entry_user_id,
              CASE WHEN teams.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
                SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
                FROM tournament_participants member
                JOIN users_extension member_user ON member_user.id = member.user_id
                WHERE member.team_id = teams.id AND member.participation_status = 'accepted'
              ), JSON_ARRAY()) END AS entry_members,
              ${competitionEntryNameSql('users', 'teams')} AS entry_name
       FROM tournament_phase_entry_assignments assignments
       JOIN tournament_phase_groups groups ON groups.id = assignments.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN tournament_entries entries ON entries.tournament_id = phases.tournament_id
         AND entries.participant_id <=> assignments.participant_id AND entries.team_id <=> assignments.team_id
       LEFT JOIN tournament_participants participants ON participants.id = entries.participant_id
       LEFT JOIN users_extension users ON users.id = participants.user_id
       LEFT JOIN tournament_teams teams ON teams.id = entries.team_id
       WHERE phases.tournament_id = ? AND assignments.assignment_type = 'direct_pass'
       ORDER BY groups.group_order, assignments.direct_round_number, assignments.direct_series_position, assignments.direct_slot_number`,
      [req.params.id]
    );
    const directPassesByGroup = new Map<string, any[]>();
    for (const pass of passes.rows) {
      const list = directPassesByGroup.get(pass.group_id) || [];
      list.push(pass);
      directPassesByGroup.set(pass.group_id, list);
    }
    const mappedSeeds = await query(
      `SELECT rules.target_group_id, rules.target_seed
       FROM tournament_advancement_rules rules
       JOIN tournament_phase_groups groups ON groups.id = rules.target_group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ? ORDER BY rules.target_group_id, rules.target_seed`,
      [req.params.id]
    );
    // The planned (not yet compiled) bracket preview needs the same per-round
    // best-of the compiler will apply, so it receives the phase overrides.
    const overrideRows = await query(
      `SELECT overrides.phase_id, overrides.round_from_start, overrides.round_from_end, overrides.best_of
       FROM tournament_phase_round_overrides overrides
       JOIN tournament_phases phases ON phases.id = overrides.phase_id
       WHERE phases.tournament_id = ?`,
      [req.params.id]
    );
    const overridesByPhase = new Map<string, any[]>();
    for (const row of overrideRows.rows as any[]) {
      const list = overridesByPhase.get(row.phase_id) || [];
      list.push({ round_from_start: row.round_from_start, round_from_end: row.round_from_end, best_of: Number(row.best_of) });
      overridesByPhase.set(row.phase_id, list);
    }
    const mappedSeedsByGroup = new Map<string, number[]>();
    for (const rule of mappedSeeds.rows as any[]) {
      const seeds = mappedSeedsByGroup.get(rule.target_group_id) || [];
      seeds.push(Number(rule.target_seed));
      mappedSeedsByGroup.set(rule.target_group_id, seeds);
    }
    return res.json({ phases: result.rows.map((row: any) => ({
      ...row,
      bracket_size: row.format === 'single_elimination' && row.group_id
        ? 2 ** Math.ceil(Math.log2(Math.max(2, Number(row.bracket_size || 0),
          Number(row.planned_entry_count || 0) + Number(row.direct_advancement_slots || 0),
          ...(directPassesByGroup.get(row.group_id) || []).map(pass =>
            Number(pass.series_position || 0) * (2 ** Number(pass.round_number || 0))))))
        : row.bracket_size,
      qualifier_count: row.qualifier_count == null ? null : Number(row.qualifier_count),
      round_overrides: overridesByPhase.get(row.phase_id) || [],
      direct_passes: directPassesByGroup.get(row.group_id) || [],
      mapped_seeds: mappedSeedsByGroup.get(row.group_id) || [],
    })) });
  } catch (error) {
    console.error('Get tournament competition error:', error);
    return res.status(500).json({ error: 'Failed to fetch tournament competition' });
  }
});

/**
 * Build an overall classification from immutable phase history. Entries that
 * reached the same phase are separated by the strongest available competitive
 * evidence. Group ranks use their materialized tiebreakers; elimination ranks
 * use series records and then game margin, so a 2-1 loss outranks a 2-0 loss.
 * Truly identical records share a competition rank and the following placement
 * skips the occupied positions.
 */
router.get('/:id/overall-standings', async (req, res) => {
  try {
    const tournamentResult = await query(
      `SELECT id, status, competition_model_version FROM tournaments WHERE id = ?`,
      [req.params.id]
    );
    if (!tournamentResult.rows.length) return res.status(404).json({ error: 'Tournament not found' });
    if (Number(tournamentResult.rows[0].competition_model_version) !== 2) {
      return res.status(409).json({ error: 'Tournament does not use the phase engine' });
    }

    const [entryResult, historyResult, resultRows, withdrawable] = await Promise.all([
      query(
        `SELECT entries.id AS entry_id, entries.initial_seed, entries.status AS entry_status,
                COALESCE(users.id, teams.id) AS entity_id,
                users.id AS entry_user_id,
                CASE WHEN teams.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
                  SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
                  FROM tournament_participants member
                  JOIN users_extension member_user ON member_user.id = member.user_id
                  WHERE member.team_id = teams.id
                    AND member.participation_status = 'accepted'
                ), JSON_ARRAY()) END AS entry_members,
                ${competitionEntryNameSql('users', 'teams')} AS entry_name
         FROM tournament_entries entries
         LEFT JOIN tournament_participants participants ON participants.id = entries.participant_id
         LEFT JOIN users_extension users ON users.id = participants.user_id
         LEFT JOIN tournament_teams teams ON teams.id = entries.team_id
         WHERE entries.tournament_id = ?`,
        [req.params.id]
      ),
      query(
        `SELECT phase_entries.entry_id, phases.id AS phase_id, phases.phase_order,
                phases.name AS phase_name, phases.format, phases.status AS phase_status,
                groups.id AS group_id, groups.name AS group_name,
                standings.rank_position, standings.matches_played, standings.wins,
                standings.losses, standings.points, standings.omp, standings.gwp, standings.ogp,
                (SELECT COUNT(*)
                 FROM tournament_series phase_series
                 JOIN tournament_phase_rounds phase_rounds ON phase_rounds.id = phase_series.round_id
                 WHERE phase_rounds.group_id = groups.id
                   AND phase_series.winner_entry_id = phase_entries.entry_id) AS series_wins,
                (SELECT COUNT(*)
                 FROM tournament_series phase_series
                 JOIN tournament_phase_rounds phase_rounds ON phase_rounds.id = phase_series.round_id
                 WHERE phase_rounds.group_id = groups.id
                   AND phase_series.loser_entry_id = phase_entries.entry_id) AS series_losses,
                (SELECT MAX(rounds.round_number)
                 FROM tournament_series series
                 JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
                 WHERE rounds.group_id = groups.id
                   AND phases.format = 'single_elimination'
                   AND series.loser_entry_id = phase_entries.entry_id) AS eliminated_round,
                (SELECT CASE
                          WHEN elimination_slot.slot_number = 1 THEN elimination_series.entry1_wins
                          ELSE elimination_series.entry2_wins
                        END
                 FROM tournament_series elimination_series
                 JOIN tournament_phase_rounds elimination_round ON elimination_round.id = elimination_series.round_id
                 JOIN tournament_series_slots elimination_slot
                   ON elimination_slot.series_id = elimination_series.id
                  AND elimination_slot.resolved_entry_id = phase_entries.entry_id
                 WHERE elimination_round.group_id = groups.id
                   AND phases.format = 'single_elimination'
                   AND elimination_series.loser_entry_id = phase_entries.entry_id
                 ORDER BY elimination_round.round_number DESC LIMIT 1) AS elimination_game_wins,
                (SELECT CASE
                          WHEN elimination_slot.slot_number = 1 THEN elimination_series.entry2_wins
                          ELSE elimination_series.entry1_wins
                        END
                 FROM tournament_series elimination_series
                 JOIN tournament_phase_rounds elimination_round ON elimination_round.id = elimination_series.round_id
                 JOIN tournament_series_slots elimination_slot
                   ON elimination_slot.series_id = elimination_series.id
                  AND elimination_slot.resolved_entry_id = phase_entries.entry_id
                 WHERE elimination_round.group_id = groups.id
                   AND phases.format = 'single_elimination'
                   AND elimination_series.loser_entry_id = phase_entries.entry_id
                 ORDER BY elimination_round.round_number DESC LIMIT 1) AS elimination_game_losses
         FROM (
           SELECT phase_entries.group_id, phase_entries.entry_id
           FROM tournament_phase_entries phase_entries
           UNION
           SELECT assignments.group_id, entries.id AS entry_id
           FROM tournament_phase_entry_assignments assignments
           JOIN tournament_phase_groups direct_groups ON direct_groups.id = assignments.group_id
           JOIN tournament_phases direct_phases ON direct_phases.id = direct_groups.phase_id
           JOIN tournament_entries entries ON entries.tournament_id = direct_phases.tournament_id
             AND entries.participant_id <=> assignments.participant_id
             AND entries.team_id <=> assignments.team_id
           LEFT JOIN tournament_phase_entries materialized
             ON materialized.group_id = assignments.group_id AND materialized.entry_id = entries.id
           WHERE assignments.assignment_type = 'direct_pass'
             AND direct_phases.tournament_id = ? AND materialized.entry_id IS NULL
         ) phase_entries
         JOIN tournament_phase_groups groups ON groups.id = phase_entries.group_id
         JOIN tournament_phases phases ON phases.id = groups.phase_id
         LEFT JOIN tournament_phase_standings standings
           ON standings.group_id = groups.id AND standings.entry_id = phase_entries.entry_id
         WHERE phases.tournament_id = ?
         ORDER BY phases.phase_order, groups.group_order`,
        [req.params.id, req.params.id]
      ),
      query(
        `SELECT entry_id, placement, placement_label, is_champion
         FROM tournament_results WHERE tournament_id = ?`,
        [req.params.id]
      ),
      withdrawableEntryIds(req.params.id),
    ]);

    const histories = new Map<string, any[]>();
    for (const row of historyResult.rows) {
      histories.set(row.entry_id, [...(histories.get(row.entry_id) || []), {
        phase_id: row.phase_id,
        phase_order: Number(row.phase_order),
        phase_name: row.phase_name,
        format: row.format,
        phase_status: row.phase_status,
        group_id: row.group_id,
        group_name: row.group_name,
        group_position: row.rank_position == null ? null : Number(row.rank_position),
        matches_played: Number(row.matches_played || 0),
        wins: Number(row.wins || 0),
        losses: Number(row.losses || 0),
        points: Number(row.points || 0),
        omp: Number(row.omp || 0),
        gwp: Number(row.gwp || 0),
        ogp: Number(row.ogp || 0),
        series_wins: Number(row.series_wins || 0),
        series_losses: Number(row.series_losses || 0),
        eliminated_round: row.eliminated_round == null ? null : Number(row.eliminated_round),
        elimination_game_wins: Number(row.elimination_game_wins || 0),
        elimination_game_losses: Number(row.elimination_game_losses || 0),
      }]);
    }
    const materializedResults = new Map(resultRows.rows.map((row: any) => [row.entry_id, row]));
    const tournamentFinished = tournamentResult.rows[0].status === 'finished';
    const standings = entryResult.rows.map((entry: any) => {
      const history = histories.get(entry.entry_id) || [];
      const furthest = history[history.length - 1] || null;
      const result: any = materializedResults.get(entry.entry_id);
      const champion = Boolean(result?.is_champion);
      const runnerUp = tournamentFinished && Number(result?.placement) === 2;
      const thirdPlace = tournamentFinished && result?.placement_label === 'Third place';
      // A podium place earned before withdrawing keeps its label; the separate
      // flag still marks the entry as withdrawn.
      const withdrawn = entry.entry_status === 'withdrawn';
      const eliminated = !champion && !runnerUp && !thirdPlace && Boolean(
        furthest?.eliminated_round || furthest?.phase_status === 'completed'
      );
      const status = champion ? 'champion' : runnerUp ? 'runner_up' : thirdPlace ? 'third_place'
        : withdrawn ? 'withdrawn' : eliminated ? 'eliminated' : 'active';
      const outcome = champion
        ? 'Champion'
        : runnerUp
          ? 'Runner-up'
          : thirdPlace
            ? 'Third place'
          : withdrawn
            ? (furthest ? `Withdrew in ${furthest.phase_name}: ${furthest.group_name}` : 'Withdrew')
          : furthest?.eliminated_round
            ? `Eliminated in ${furthest.phase_name}, round ${furthest.eliminated_round}`
            : eliminated && furthest?.group_position
              ? `Eliminated in ${furthest.phase_name}: ${furthest.group_name}, position ${furthest.group_position}`
              : furthest
                ? `Active in ${furthest.phase_name}: ${furthest.group_name}`
                : 'Registered';
      // Descending numeric vectors make the ranking rules explicit and keep
      // display order independent from labels or UUIDs. Initial seed is only a
      // deterministic display fallback and never breaks a competitive tie.
      const rankVector = result?.placement != null
        ? [3, -Number(result.placement)]
        : furthest?.eliminated_round
          ? [
              2,
              furthest.phase_order,
              1,
              furthest.eliminated_round,
              furthest.series_wins,
              -furthest.series_losses,
              furthest.elimination_game_wins,
              -furthest.elimination_game_losses,
              furthest.points,
              furthest.wins,
              -furthest.losses,
              furthest.omp,
              furthest.gwp,
              furthest.ogp,
            ]
          : [
              2,
              furthest?.phase_order || 0,
              eliminated || withdrawn ? 0 : 2,
              -Number(furthest?.group_position || 999),
              furthest?.points || 0,
              furthest?.wins || 0,
              -(furthest?.losses || 0),
              furthest?.omp || 0,
              furthest?.gwp || 0,
              furthest?.ogp || 0,
            ];
      return {
        entry_id: entry.entry_id,
        entity_id: entry.entity_id,
        entry_user_id: entry.entry_user_id,
        entry_members: typeof entry.entry_members === 'string' ? JSON.parse(entry.entry_members) : (entry.entry_members || []),
        entry_name: entry.entry_name,
        initial_seed: Number(entry.initial_seed || 0),
        status,
        withdrawn,
        can_withdraw: withdrawable.has(entry.entry_id),
        outcome,
        rank_vector: rankVector,
        furthest_phase_order: Number(furthest?.phase_order || 0),
        history,
      };
    });

    const compareVectors = (left: number[], right: number[]) => {
      const length = Math.max(left.length, right.length);
      for (let index = 0; index < length; index += 1) {
        const difference = (right[index] || 0) - (left[index] || 0);
        if (difference !== 0) return difference;
      }
      return 0;
    };
    standings.sort((left: any, right: any) =>
      compareVectors(left.rank_vector, right.rank_vector)
      || left.initial_seed - right.initial_seed
      || left.entry_name.localeCompare(right.entry_name)
    );
    let previousRankVector: string | null = null;
    let placement = 0;
    const ranked = standings.map((standing: any, index: number) => {
      const rankVectorKey = JSON.stringify(standing.rank_vector);
      if (rankVectorKey !== previousRankVector) placement = index + 1;
      previousRankVector = rankVectorKey;
      const { rank_vector, ...publicStanding } = standing;
      return { ...publicStanding, placement };
    });
    return res.json({ standings: ranked });
  } catch (error) {
    console.error('Overall tournament standings error:', error);
    return res.status(500).json({ error: 'Failed to load overall tournament standings' });
  }
});

router.get('/:id/phases/:phaseId/standings', async (req, res) => {
  const result = await query(
    `SELECT s.*, g.name AS group_name, g.status AS group_status, e.entry_type, e.status AS entry_status,
            u.id AS entry_user_id,
            CASE WHEN tt.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = tt.id
                AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry_members,
            ${competitionEntryNameSql('u', 'tt')} AS entry_name
     FROM tournament_phase_standings s
     JOIN tournament_phase_groups g ON g.id = s.group_id
     JOIN tournament_phases p ON p.id = g.phase_id
     JOIN tournament_entries e ON e.id = s.entry_id
     LEFT JOIN tournament_participants tp ON tp.id = e.participant_id
     LEFT JOIN users_extension u ON u.id = tp.user_id
     LEFT JOIN tournament_teams tt ON tt.id = e.team_id
     WHERE p.tournament_id = ? AND p.id = ?
     ORDER BY g.group_order, s.rank_position IS NULL, s.rank_position, s.points DESC`,
    [req.params.id, req.params.phaseId]
  );
  const passes = await query(
    `SELECT assignments.group_id, entries.id AS entry_id, 'direct_pass' AS assignment_type,
            NULL AS rank_position, 0 AS matches_played, 0 AS wins, 0 AS losses,
            0 AS points, 0 AS omp, 0 AS gwp, 0 AS ogp,
            groups.name AS group_name, groups.status AS group_status, entries.entry_type,
            entries.status AS entry_status,
            users.id AS entry_user_id,
            CASE WHEN teams.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = teams.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry_members,
            ${competitionEntryNameSql('users', 'teams')} AS entry_name
     FROM tournament_phase_entry_assignments assignments
     JOIN tournament_phase_groups groups ON groups.id = assignments.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     JOIN tournament_entries entries ON entries.tournament_id = phases.tournament_id
       AND entries.participant_id <=> assignments.participant_id AND entries.team_id <=> assignments.team_id
     LEFT JOIN tournament_phase_standings existing
       ON existing.group_id = groups.id AND existing.entry_id = entries.id
     LEFT JOIN tournament_participants participants ON participants.id = entries.participant_id
     LEFT JOIN users_extension users ON users.id = participants.user_id
     LEFT JOIN tournament_teams teams ON teams.id = entries.team_id
     WHERE phases.tournament_id = ? AND phases.id = ?
       AND assignments.assignment_type = 'direct_pass' AND existing.entry_id IS NULL`,
    [req.params.id, req.params.phaseId]
  );
  return res.json({ standings: [...result.rows, ...passes.rows] });
});

router.get('/:id/phases/:phaseId/bracket', async (req, res) => {
  const result = await query(
    `SELECT g.id AS group_id, g.name AS group_name, r.id AS round_id, r.round_number, r.name AS round_name,
            s.id AS series_id, s.series_position, s.series_role, s.status, s.best_of, s.entry1_wins, s.entry2_wins,
            s.winner_entry_id, sl.slot_number, sl.source_type, sl.source_group_seed,
            sl.source_series_id, sl.source_outcome, sl.resolved_entry_id,
            u.id AS resolved_entry_user_id,
            CASE WHEN tt.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = tt.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS resolved_entry_members,
            ${competitionEntryNameSql('u', 'tt')} AS resolved_entry_name
     FROM tournament_phase_groups g
     JOIN tournament_phases p ON p.id = g.phase_id
     JOIN tournament_phase_rounds r ON r.group_id = g.id
     JOIN tournament_series s ON s.round_id = r.id
     JOIN tournament_series_slots sl ON sl.series_id = s.id
     LEFT JOIN tournament_entries e ON e.id = sl.resolved_entry_id
     LEFT JOIN tournament_participants tp ON tp.id = e.participant_id
     LEFT JOIN users_extension u ON u.id = tp.user_id
     LEFT JOIN tournament_teams tt ON tt.id = e.team_id
     WHERE p.tournament_id = ? AND p.id = ? AND p.format = 'single_elimination'
     ORDER BY g.group_order, r.round_number, s.series_position, sl.slot_number`,
    [req.params.id, req.params.phaseId]
  );
  return res.json({ slots: result.rows });
});

/**
 * Return phase games with the presentation metadata used by tournament detail.
 * tournament_games is authoritative for phase results; ranked match metadata is
 * a fallback, while unranked replay URLs are resolved through tournament_game_id.
 * display_date follows the combined match feed: pending replay detection takes
 * precedence until a result exists, then the played date takes precedence.
 */
router.get('/:id/phases/:phaseId/games', async (req, res) => {
  // A resumed game produces one replay per file, so an earlier confidence-one
  // replay stays open after a later one records the result. The pending-replay
  // join excludes closed games so they show the recorded result, as the
  // combined match feed does.
  const result = await query(
    `SELECT games.id AS game_id, games.game_number, games.status, games.confirmation_status, games.played_at,
            CASE WHEN games.status NOT IN ('completed', 'cancelled') AND pending_replay.id IS NOT NULL
                 THEN COALESCE(pending_replay.detected_at, pending_replay.created_at, games.updated_at, games.created_at)
                 ELSE COALESCE(games.played_at, games.updated_at, games.created_at) END AS display_date,
            games.organizer_action,
            games.winner_entry_id, series.id AS series_id, series.series_role, series.best_of,
            phases.id AS phase_id, phases.name AS phase_name,
            rounds.round_number, groups.id AS group_id, groups.name AS group_name,
            games.entry1_id, games.entry2_id,
            participant1.user_id AS entry1_user_id,
            participant2.user_id AS entry2_user_id,
            CASE WHEN team1.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = team1.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry1_members,
            CASE WHEN team2.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = team2.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry2_members,
            games.map,
            games.winner_faction,
            games.loser_faction,
            games.winner_side,
            games.winner_comments, games.winner_rating, games.loser_comments, games.loser_rating,
            (SELECT replay.integration_confidence FROM replays replay
             WHERE replay.tournament_game_id = games.id AND replay.deleted_at IS NULL
             ORDER BY replay.detected_at DESC, replay.created_at DESC LIMIT 1) AS replay_confidence,
            (SELECT replay.replay_url FROM replays replay
             WHERE replay.tournament_game_id = games.id AND replay.deleted_at IS NULL
             ORDER BY replay.detected_at DESC LIMIT 1) AS replay_url,
            games.replay_downloads,
            pending_replay.id AS pending_replay_id,
            pending_replay.parse_summary AS pending_replay_summary,
            pending_replay.integration_confidence AS pending_replay_confidence,
            pending_replay.parse_status AS pending_replay_parse_status,
            pending_replay.replay_url AS pending_replay_url,
            COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT(
                'id', stream.id,
                'stream_url', stream.stream_url,
                'streamer_user_id', stream.streamer_user_id,
                'streamer_nickname', stream_user.nickname,
                'created_at', stream.created_at,
                'updated_at', stream.updated_at
              ))
              FROM tournament_game_streams stream
              JOIN users_extension stream_user ON stream_user.id = stream.streamer_user_id
              WHERE stream.game_id = games.id
            ), JSON_ARRAY()) AS stream_links,
            ${competitionEntryNameSql('user1', 'team1')} AS entry1_name,
            ${competitionEntryNameSql('user2', 'team2')} AS entry2_name,
            CASE WHEN team1.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = team1.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry1_members,
            CASE WHEN team2.id IS NULL THEN JSON_ARRAY() ELSE COALESCE((
              SELECT JSON_ARRAYAGG(JSON_OBJECT('user_id', member_user.id, 'nickname', member_user.nickname))
              FROM tournament_participants member
              JOIN users_extension member_user ON member_user.id = member.user_id
              WHERE member.team_id = team2.id AND member.participation_status = 'accepted'
            ), JSON_ARRAY()) END AS entry2_members,
            entry1.team_id AS entry1_team_id,
            entry2.team_id AS entry2_team_id
     FROM tournament_games games
     JOIN tournament_series series ON series.id = games.series_id
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     JOIN tournament_entries entry1 ON entry1.id = games.entry1_id
     JOIN tournament_entries entry2 ON entry2.id = games.entry2_id
     LEFT JOIN tournament_participants participant1 ON participant1.id = entry1.participant_id
     LEFT JOIN tournament_participants participant2 ON participant2.id = entry2.participant_id
     LEFT JOIN users_extension user1 ON user1.id = participant1.user_id
     LEFT JOIN users_extension user2 ON user2.id = participant2.user_id
     LEFT JOIN tournament_teams team1 ON team1.id = entry1.team_id
     LEFT JOIN tournament_teams team2 ON team2.id = entry2.team_id
     LEFT JOIN replays pending_replay
       ON games.status NOT IN ('completed', 'cancelled')
      AND pending_replay.id = (
         SELECT replay.id FROM replays replay
         WHERE replay.tournament_game_id = games.id
           AND replay.parse_status IN ('parsed', 'due')
           AND replay.integration_confidence = 1
           AND replay.match_id IS NULL
           AND replay.deleted_at IS NULL
         ORDER BY replay.detected_at DESC, replay.created_at DESC
         LIMIT 1
       )
     WHERE phases.tournament_id = ? AND phases.id = ?
     ORDER BY groups.group_order, rounds.round_number, series.series_position, games.game_number`,
    [req.params.id, req.params.phaseId]
  );
  // Administrative resolution is detected from the authoritative series score
  // minus real completed game wins. This also recovers converted legacy series,
  // where placeholder organizer rows intentionally remained in legacy tables.
  const decisionResult = await query(
    `SELECT series.id AS series_id, series.best_of, series.entry1_wins, series.entry2_wins,
            series.winner_entry_id, series.loser_entry_id, series.completed_at,
            phases.id AS phase_id, phases.name AS phase_name,
            rounds.round_number, groups.id AS group_id, groups.name AS group_name,
            slot1.resolved_entry_id AS entry1_id, slot2.resolved_entry_id AS entry2_id,
            ${competitionEntryNameSql('user1', 'team1')} AS entry1_name,
            ${competitionEntryNameSql('user2', 'team2')} AS entry2_name,
            (SELECT COUNT(*) FROM tournament_games played1
             WHERE played1.series_id = series.id AND played1.status = 'completed'
               AND played1.organizer_action IS NULL
               AND played1.winner_entry_id = slot1.resolved_entry_id) AS entry1_played_wins,
            (SELECT COUNT(*) FROM tournament_games played2
             WHERE played2.series_id = series.id AND played2.status = 'completed'
               AND played2.organizer_action IS NULL
               AND played2.winner_entry_id = slot2.resolved_entry_id) AS entry2_played_wins,
            (SELECT administrative.organizer_action FROM tournament_games administrative
             WHERE administrative.series_id = series.id
               AND administrative.organizer_action IS NOT NULL
             ORDER BY administrative.played_at DESC, administrative.game_number DESC LIMIT 1) AS organizer_action,
            (SELECT administrative.played_at FROM tournament_games administrative
             WHERE administrative.series_id = series.id
               AND administrative.organizer_action IS NOT NULL
             ORDER BY administrative.played_at DESC, administrative.game_number DESC LIMIT 1) AS decided_at
     FROM tournament_series series
     JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
     JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
     JOIN tournament_phases phases ON phases.id = groups.phase_id
     JOIN tournament_series_slots slot1 ON slot1.series_id = series.id AND slot1.slot_number = 1
     JOIN tournament_series_slots slot2 ON slot2.series_id = series.id AND slot2.slot_number = 2
     JOIN tournament_entries entry1 ON entry1.id = slot1.resolved_entry_id
     JOIN tournament_entries entry2 ON entry2.id = slot2.resolved_entry_id
     LEFT JOIN tournament_participants participant1 ON participant1.id = entry1.participant_id
     LEFT JOIN tournament_participants participant2 ON participant2.id = entry2.participant_id
     LEFT JOIN users_extension user1 ON user1.id = participant1.user_id
     LEFT JOIN users_extension user2 ON user2.id = participant2.user_id
     LEFT JOIN tournament_teams team1 ON team1.id = entry1.team_id
     LEFT JOIN tournament_teams team2 ON team2.id = entry2.team_id
     WHERE phases.tournament_id = ? AND phases.id = ? AND series.status = 'completed'`,
    [req.params.id, req.params.phaseId]
  );
  const administrativeDecisions = decisionResult.rows
    .filter((series: any) =>
      Number(series.entry1_wins) > Number(series.entry1_played_wins)
      || Number(series.entry2_wins) > Number(series.entry2_played_wins)
    )
    .map((series: any) => ({
      ...series,
      decision_id: `admin-${series.series_id}`,
      organizer_action: series.organizer_action || 'legacy_admin_decision',
      decided_at: series.decided_at || series.completed_at,
      entry1_awarded_wins: Math.max(0, Number(series.entry1_wins) - Number(series.entry1_played_wins)),
      entry2_awarded_wins: Math.max(0, Number(series.entry2_wins) - Number(series.entry2_played_wins)),
    }));
  return res.json({ games: result.rows, administrative_decisions: administrativeDecisions });
});

/** Return confirmed phase-engine series schedules for the Events page. */
router.get('/:id/scheduled-series', async (req, res) => {
  try {
    const result = await query(
      `SELECT proposals.tournament_series_id AS series_id,
              MIN(slots.slot_datetime) AS scheduled_datetime,
              proposals.status AS scheduled_status,
              tournaments.name AS tournament_name,
              entry1_user.id AS player1_id,
              entry2_user.id AS player2_id,
              ${competitionEntryNameSql('entry1_user', 'team1')} AS player1_name,
              ${competitionEntryNameSql('entry2_user', 'team2')} AS player2_name,
              entry1.team_id AS player1_team_id,
              entry2.team_id AS player2_team_id
       FROM match_schedule_proposals proposals
       JOIN match_schedule_slots slots ON slots.proposal_id = proposals.id
       JOIN tournament_series series ON series.id = proposals.tournament_series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       JOIN tournaments ON tournaments.id = phases.tournament_id
       JOIN tournament_series_slots series_slot1
         ON series_slot1.series_id = series.id AND series_slot1.slot_number = 1
       JOIN tournament_series_slots series_slot2
         ON series_slot2.series_id = series.id AND series_slot2.slot_number = 2
       JOIN tournament_entries entry1 ON entry1.id = series_slot1.resolved_entry_id
       JOIN tournament_entries entry2 ON entry2.id = series_slot2.resolved_entry_id
       LEFT JOIN tournament_participants participant1 ON participant1.id = entry1.participant_id
       LEFT JOIN tournament_participants participant2 ON participant2.id = entry2.participant_id
       LEFT JOIN users_extension entry1_user ON entry1_user.id = participant1.user_id
       LEFT JOIN users_extension entry2_user ON entry2_user.id = participant2.user_id
       LEFT JOIN tournament_teams team1 ON team1.id = entry1.team_id
       LEFT JOIN tournament_teams team2 ON team2.id = entry2.team_id
       WHERE phases.tournament_id = ?
         AND proposals.challenge_mode = 'tournament'
         AND proposals.status = 'confirmed'
         AND slots.status = 'confirmed'
       GROUP BY proposals.tournament_series_id, proposals.status, tournaments.name,
                entry1_user.id, entry2_user.id, entry1.team_id, entry2.team_id,
                player1_name, player2_name
       ORDER BY scheduled_datetime ASC`,
      [req.params.id]
    );
    return res.json({ schedules: result.rows || [] });
  } catch (error) {
    console.error('Get scheduled phase-engine series error:', error);
    return res.status(500).json({ error: 'Failed to fetch scheduled series' });
  }
});

export default router;
