import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { TournamentFormatDefinition, TournamentMode } from '../../frontend/src/types/tournament';
import { buildFormatTemplate, buildPhaseDefinition, newDefinitionId } from '../../frontend/src/utils/tournamentFormatTemplates';
import { installFault, removeFault } from '../support/faultInjection';
import { localStack, runSql, sqlLiteral } from '../support/localStack';
import {
  closePrepareStart, competition, createTournament, englishDefaultNames, entriesBySeed, finalResults, groupByes,
  groupSeries, groupStandings, participants, phaseGames, pickPlayers, recordWinner, registerPlayers, registerTeams,
  signInAll, startPhase, tournamentRow,
} from '../support/tournamentLifecycle';
import { signIn, uiRequest, type UiSession } from '../support/uiApi';

/**
 * Withdrawal of an entry from a running tournament (issue #11), in every
 * format and modality. Unless a test says otherwise the better (lower) initial
 * seed wins each game, so ranks and pairings are fixed and were worked out by
 * hand from the seeds.
 */
const organizerName = process.env.E2E_TOURNAMENT_ORGANIZER || 'Blair';
const db = localStack.tournamentDb;
const names = englishDefaultNames();

interface Preview { blocked_reason: string | null; replaceable: boolean; group_moves_up: boolean; candidates: Array<{ entry_id: string }> }

/** A started tournament with helpers that speak in initial seeds. */
class Scenario {
  private constructor(readonly organizer: UiSession, readonly players: UiSession[], readonly id: string,
    private readonly entries: Map<number, { id: string; name: string }>) {}

  static async start(label: string, definition: TournamentFormatDefinition, playerCount: number,
    mode: TournamentMode = 'unranked', beforeClose?: (id: string, organizer: UiSession, players: UiSession[]) => Promise<void>) {
    const organizer = await signIn(organizerName);
    const players = await signInAll(pickPlayers(playerCount, [organizerName]));
    const stamp = Date.now();
    const teams = mode === 'team';
    const id = await createTournament(organizer, {
      name: `Withdrawal ${label} ${stamp}`, mode, definition, maxParticipants: teams ? playerCount / 2 : playerCount,
    });
    if (teams) {
      await registerTeams(organizer, id, Array.from({ length: playerCount / 2 }, (_, index) => ({
        name: `Withdrawal team ${index + 1} ${stamp}`, captain: players[index * 2], teammate: players[index * 2 + 1],
      })));
    } else {
      await registerPlayers(organizer, id, players);
    }
    await beforeClose?.(id, organizer, players);
    await closePrepareStart(organizer, id);
    return new Scenario(organizer, players, id, entriesBySeed(id));
  }

  entry(seed: number): string { return this.entries.get(seed)!.id; }

  seed(entryId: string): number { return [...this.entries].find(([, entry]) => entry.id === entryId)![0]; }

  async pending(phaseId?: string) {
    return (await phaseGames(this.id)).filter((game) => game.status === 'pending' && (!phaseId || game.phase_id === phaseId));
  }

  /** Record the open game between two seeds. */
  async win(winner: number, loser: number) {
    const pair = [this.entry(winner), this.entry(loser)].sort().join();
    const game = (await this.pending()).find((row) => [row.entry1_id, row.entry2_id].sort().join() === pair);
    if (!game) throw new Error(`Seeds ${winner} and ${loser} have no open game`);
    return recordWinner(this.organizer, this.id, game.game_id, this.entry(winner));
  }

  /** Play every open game of a phase, or of one of its groups, to the better seed. */
  async playAll(phaseId: string, groupId?: string) {
    for (;;) {
      const games = (await this.pending(phaseId)).filter((game) => !groupId || game.group_id === groupId);
      if (!games.length) return;
      for (const game of games) {
        const better = Math.min(this.seed(game.entry1_id), this.seed(game.entry2_id));
        await recordWinner(this.organizer, this.id, game.game_id, this.entry(better));
      }
    }
  }

  async preview(seed: number) {
    const { data } = await uiRequest<Preview>(this.organizer, 'GET', '/tournaments/:id/entries/:entryId/withdrawal', {
      params: { id: this.id, entryId: this.entry(seed) },
    });
    return { blocked: data.blocked_reason, replaceable: data.replaceable, groupMovesUp: data.group_moves_up, candidates: data.candidates.map((row) => this.seed(row.entry_id)) };
  }

  /** `replacement`: a seed, `null` for nobody, or omitted when no choice is sent. */
  async withdraw(seed: number, replacement?: number | null, options: { expectStatus?: number; as?: UiSession } = {}) {
    const { data } = await uiRequest(options.as || this.organizer, 'POST', '/tournaments/:id/entries/:entryId/withdrawal', {
      params: { id: this.id, entryId: this.entry(seed) },
      body: replacement === undefined ? {} : { replacement_entry_id: replacement === null ? null : this.entry(replacement) },
      expectStatus: options.expectStatus,
    });
    return data;
  }

  /** Status of each seed in the tournament standings. */
  async statuses(): Promise<Record<number, string>> {
    const { data } = await uiRequest<{ standings: Array<{ entry_id: string; status: string }> }>(
      null, 'GET', '/tournaments/:id/overall-standings', { params: { id: this.id } });
    return Object.fromEntries(data.standings.map((row) => [this.seed(row.entry_id), row.status]));
  }

  ranking(groupId: string): number[] {
    return [...groupStandings(groupId).values()].sort((a, b) => a.rank_position! - b.rank_position!).map((row) => row.seed);
  }

  placements() { return finalResults(this.id).map((row) => row.seed); }
}

const rule = (source: string, rank: number, target: string, seed: number) => ({
  id: newDefinitionId(), source_group_id: source, source_rank: rank, target_group_id: target, target_seed: seed,
});

/** Leagues whose qualifiers feed one best-of-N bracket. `seeds[g]` lists the target seeds of group g by rank. */
function leaguesIntoBracket(seeds: number[][], bestOf: 1 | 3 = 1, directSlots = 0) {
  const leagues = buildPhaseDefinition('Leagues', 1, 'round_robin', names, seeds.length);
  leagues.default_best_of = 1;
  const bracket = buildPhaseDefinition('Bracket', 2, 'single_elimination', names, 1);
  bracket.default_best_of = bestOf;
  bracket.groups[0].direct_advancement_slots = directSlots;
  leagues.groups.forEach((group, index) => { group.advance_count = seeds[index].length; });
  const definition: TournamentFormatDefinition = {
    phases: [leagues, bracket],
    advancement_rules: seeds.flatMap((targets, index) =>
      targets.map((seed, rank) => rule(leagues.groups[index].id, rank + 1, bracket.groups[0].id, seed))),
  };
  return { definition, leagues, bracket, target: bracket.groups[0].id };
}

function swiss(rounds: number) {
  const definition = buildFormatTemplate('swiss', names);
  definition.phases[0].default_best_of = 1;
  definition.phases[0].swiss = { round_count: rounds, avoid_rematches: true };
  return definition;
}

test.describe.configure({ timeout: 180_000 });

test('Swiss: awards the open series, skips later pairings, and ranks withdrawn entries last', async () => {
  const s = await Scenario.start('Swiss', swiss(3), 5);
  const groupId = (await competition(s.id))[0].group_id!;

  await s.withdraw(1, undefined, { as: s.players[0], expectStatus: 403 });
  // Seed 5 sits out round 1, so there is no series to award.
  expect(await s.preview(5)).toEqual({ blocked: null, replaceable: false, groupMovesUp: true, candidates: [] });
  expect(await s.withdraw(5)).toMatchObject({ awarded_series: 0, replacement_entry_id: null });
  expect(await s.withdraw(3)).toMatchObject({ awarded_series: 1 });
  expect(await s.withdraw(3, undefined, { expectStatus: 409 })).toMatchObject({ reason: 'already_withdrawn' });
  expect(await s.statuses()).toMatchObject({ 1: 'active', 3: 'withdrawn', 5: 'withdrawn' });

  await s.win(2, 4);
  // Three entries remain: the lowest one without a bye rests.
  expect(groupSeries(groupId).filter((row) => row.round === 2).map((row) => row.seeds)).toEqual([[1, 2]]);
  await s.win(1, 2);
  expect(groupSeries(groupId).filter((row) => row.round === 3).map((row) => row.seeds)).toEqual([[1, 4]]);
  await s.win(1, 4);
  expect(groupByes(groupId).map((bye) => [bye.round, bye.seed])).toEqual([[1, 5], [2, 4], [3, 2]]);

  expect(tournamentRow(s.id).status).toBe('finished');
  expect(s.ranking(groupId)).toEqual([1, 2, 4, 5, 3]);
  expect(s.placements()).toEqual([1, 2, 4, 5, 3]);
  // The awarded series counts for the standings but not as a played game:
  // seed 1 played two games and seed 3 none.
  expect(groupStandings(groupId).get(1)).toMatchObject({ matches_played: 3, wins: 3, gwp: 100 });
  expect(groupStandings(groupId).get(3)).toMatchObject({ matches_played: 1, losses: 1, gwp: 0 });

  const phaseId = (await competition(s.id))[0].phase_id;
  const { data } = await uiRequest(null, 'GET', '/tournaments/:id/phases/:phaseId/games', { params: { id: s.id, phaseId } });
  expect(data.administrative_decisions.map((row: any) => [s.seed(row.winner_entry_id), s.seed(row.loser_entry_id), row.organizer_action]))
    .toEqual([[1, 3, 'withdrawal']]);
  const [audit] = runSql(
    `SELECT COUNT(*) AS n FROM ${db}.audit_logs WHERE details LIKE '%TOURNAMENT_ENTRY_WITHDRAWN%' AND details LIKE ${sqlLiteral(`%${s.id}%`)};`);
  expect(Number(audit.n)).toBe(2);
});

test('Swiss: a group with one active entry left finishes on byes', async () => {
  const s = await Scenario.start('Swiss single', swiss(4), 4);
  await s.withdraw(4);
  await s.withdraw(3);
  expect(tournamentRow(s.id).status).toBe('in_progress');
  expect(await s.withdraw(2)).toMatchObject({ awarded_series: 1, tournament_completed: true });
  expect(tournamentRow(s.id).status).toBe('finished');
  expect(s.placements()[0]).toBe(1);
  expect((await s.preview(1)).blocked).toBe('not_running');
});

test('team league: played results stay and the rest are awarded, atomically', async () => {
  const definition = buildFormatTemplate('league', names);
  definition.phases[0].default_best_of = 1;
  const s = await Scenario.start('team league', definition, 6, 'team');
  const groupId = (await competition(s.id))[0].group_id!;
  await s.win(2, 1);

  // A failure while awarding must leave the entry active and its series open.
  const before = groupSeries(groupId);
  installFault({
    name: 'withdrawal', table: 'tournament_series',
    when: `NEW.status = 'completed' AND NEW.round_id IN (SELECT id FROM ${db}.tournament_phase_rounds WHERE group_id = ${sqlLiteral(groupId)})`,
  });
  try {
    await s.withdraw(2, undefined, { expectStatus: 500 });
  } finally {
    removeFault('withdrawal');
  }
  expect(groupSeries(groupId)).toEqual(before);
  expect((await s.statuses())[2]).toBe('active');

  expect(await s.withdraw(2)).toMatchObject({ awarded_series: 1 });
  expect(groupSeries(groupId).find((row) => [...row.seeds].sort().join() === '1,2')!.winnerSeed).toBe(2);
  await s.win(1, 3);
  expect(tournamentRow(s.id).status).toBe('finished');
  expect(s.placements()).toEqual([1, 3, 2]);
});

test('ranked elimination: later opponents advance, and a finalist keeps second place', async () => {
  const definition = buildFormatTemplate('elimination', names);
  definition.phases[0].default_best_of = 1;
  definition.phases[0].round_overrides = [];
  const s = await Scenario.start('elimination', definition, 4, 'ranked');
  await s.win(1, 4);
  // Seed 1 waits for its final opponent and seed 4 for the bronze one.
  expect(await s.withdraw(1)).toMatchObject({ awarded_series: 0 });
  expect(await s.withdraw(4)).toMatchObject({ awarded_series: 0 });
  expect(await s.win(2, 3)).toMatchObject({ tournamentCompleted: true });
  expect(finalResults(s.id).map((row) => [row.seed, row.label])).toEqual([
    [2, 'Champion'], [1, 'Runner-up'], [3, 'Third place'], [4, null],
  ]);
  expect(await s.statuses()).toEqual({ 1: 'runner_up', 2: 'champion', 3: 'third_place', 4: 'withdrawn' });
});

test('substitution in a prepared phase: same group only, then two withdrawn entries meet', async () => {
  // Snake draw: group A holds seeds 1, 4, 5 and group B seeds 2, 3, 6.
  const { definition, leagues, bracket, target } = leaguesIntoBracket([[1, 3], [2, 4]]);
  const s = await Scenario.start('substitution', definition, 6);
  await s.playAll(leagues.id);
  const semifinals = () => groupSeries(target).filter((row) => row.round === 1).map((row) => row.seeds);
  expect(semifinals()).toEqual([[1, 3], [2, 4]]);
  expect(await s.statuses()).toMatchObject({ 4: 'active', 5: 'eliminated', 6: 'eliminated' });
  expect((await s.preview(6)).blocked).toBe('not_in_play');

  expect(await s.preview(4)).toEqual({ blocked: null, replaceable: true, groupMovesUp: false, candidates: [5] });
  expect(await s.withdraw(4, undefined, { expectStatus: 409 })).toMatchObject({ reason: 'replacement_required' });
  expect(await s.withdraw(4, 6, { expectStatus: 409 })).toMatchObject({ reason: 'replacement_invalid' });
  await s.withdraw(4, 5);
  expect(semifinals()).toEqual([[1, 3], [2, 5]]);
  expect(await s.statuses()).toMatchObject({ 4: 'withdrawn', 5: 'active', 6: 'eliminated' });

  // The substitute withdraws too and nobody is left in group A; then the
  // organizer declines the available substitute for seed 2.
  expect(await s.preview(5)).toEqual({ blocked: null, replaceable: true, groupMovesUp: false, candidates: [] });
  expect(await s.withdraw(5)).toMatchObject({ awarded_series: 0 });
  expect((await s.preview(2)).candidates).toEqual([6]);
  expect(await s.withdraw(2, null)).toMatchObject({ awarded_series: 0 });
  expect(groupSeries(target).filter((row) => row.round === 1).map((row) => row.status)).toEqual(['ready', 'ready']);

  await startPhase(s.organizer, s.id, bracket.id);
  expect(groupSeries(target).filter((row) => row.round === 1).map((row) => row.status)).toEqual(['ready', 'cancelled']);
  expect(await s.win(1, 3)).toMatchObject({ tournamentCompleted: true });
  expect(s.placements().slice(0, 2)).toEqual([1, 3]);
});

test('substitution in a running phase: chosen by the organizer, and only before playing', async () => {
  const { definition, leagues, bracket, target } = leaguesIntoBracket([[1, 2]], 3);
  const s = await Scenario.start('nominated', definition, 5);
  await s.playAll(leagues.id);
  await startPhase(s.organizer, s.id, bracket.id);

  const [game] = await s.pending(bracket.id);
  const proposalId = randomUUID();
  runSql(`INSERT INTO ${db}.match_schedule_proposals (id, tournament_series_id, proposed_by_user_id, proposed_at, status)
          VALUES (${sqlLiteral(proposalId)}, ${sqlLiteral(game.series_id)}, ${sqlLiteral(s.players[0].userId)}, NOW(), 'pending');`);
  const replayId = randomUUID();
  runSql(`INSERT INTO ${db}.replays (id, replay_filename, replay_path, parse_status, integration_confidence, tournament_game_id)
          VALUES (${sqlLiteral(replayId)}, 'withdrawal-e2e.bz2', '/withdrawal-e2e/${replayId}.bz2', 'parsed', 1, ${sqlLiteral(game.game_id)});`);
  try {
    expect(await s.withdraw(2, 4, { expectStatus: 409 })).toMatchObject({ reason: 'pending_replay' });
  } finally {
    runSql(`DELETE FROM ${db}.replays WHERE id = ${sqlLiteral(replayId)};`);
  }

  expect((await s.preview(2)).candidates).toEqual([3, 4, 5]);
  await s.withdraw(2, 4);
  expect(groupSeries(target).map((row) => row.seeds)).toEqual([[1, 4]]);
  expect(runSql(`SELECT id FROM ${db}.match_schedule_proposals WHERE id = ${sqlLiteral(proposalId)};`)).toEqual([]);

  // Seed 1 has now played, so its place can no longer be taken.
  await s.win(1, 4);
  expect(await s.preview(1)).toEqual({ blocked: null, replaceable: false, groupMovesUp: false, candidates: [] });
  expect(await s.withdraw(1)).toMatchObject({ awarded_series: 1, tournament_completed: true });
  expect(s.placements()).toEqual([4, 1]);
  const [series] = runSql(`SELECT entry1_wins, entry2_wins FROM ${db}.tournament_series WHERE id = ${sqlLiteral(game.series_id)};`);
  expect([Number(series.entry1_wins), Number(series.entry2_wins)].sort()).toEqual([1, 2]);
});

test('a qualifier who withdraws before the next phase exists lets its group move up', async () => {
  const { definition, leagues, target } = leaguesIntoBracket([[1, 3], [2, 4]]);
  const s = await Scenario.start('move up', definition, 6);
  const [groupA] = leagues.groups;
  await s.playAll(leagues.id, groupA.id);
  expect(s.ranking(groupA.id)).toEqual([1, 4, 5]);
  expect(await s.preview(1)).toEqual({ blocked: null, replaceable: false, groupMovesUp: true, candidates: [] });
  await s.withdraw(1);
  expect(s.ranking(groupA.id)).toEqual([4, 5, 1]);
  await s.playAll(leagues.id);
  expect(groupSeries(target).filter((row) => row.round === 1).map((row) => row.seeds)).toEqual([[4, 3], [2, 5]]);
});

test('missing qualifiers and a withdrawn direct pass leave byes in the next phase', async () => {
  const { definition, leagues, bracket, target } = leaguesIntoBracket([[1, 2, 3]], 1, 1);
  const s = await Scenario.start('holes', definition, 5, 'unranked', async (id, organizer, players) => {
    const strongest = (await participants(id)).find((row) => row.user_id === players[0].userId)!;
    await uiRequest(organizer, 'PUT', '/tournaments/:id/direct-pass/:entityType/:entityId', {
      params: { id, entityType: 'participant', entityId: strongest.id },
      body: { group_id: target, round_number: 1, note: '' },
    });
  });
  // The league keeps seeds 2 and 3 for three qualifying ranks.
  for (const seed of [1, 4, 5]) await s.withdraw(seed);
  await s.playAll(leagues.id);
  expect(groupSeries(target).filter((row) => row.round === 1).map((row) => row.winnerSeed).sort()).toEqual([2, 3]);
  await startPhase(s.organizer, s.id, bracket.id);
  expect(await s.win(2, 3)).toMatchObject({ tournamentCompleted: true });
  expect(s.placements()).toEqual([2, 3]);
});

test('a next phase with a single entry closes when it starts', async () => {
  const { definition, bracket } = leaguesIntoBracket([[1, 2]]);
  const s = await Scenario.start('single entry', definition, 3);
  await s.withdraw(3);
  expect(await s.withdraw(2)).toMatchObject({ awarded_series: 1, progression_failed: false });
  await startPhase(s.organizer, s.id, bracket.id);
  expect(tournamentRow(s.id).status).toBe('finished');
  expect(s.placements()).toEqual([1]);
});
