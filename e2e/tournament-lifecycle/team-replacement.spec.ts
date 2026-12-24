import { expect, test } from '@playwright/test';
import { buildFormatTemplate } from '../../frontend/src/utils/tournamentFormatTemplates';
import { localStack, runSql, sqlLiteral } from '../support/localStack';
import {
  closePrepareStart, createTournament, englishDefaultNames, pickPlayers, registerTeams, signInAll,
} from '../support/tournamentLifecycle';
import { signIn, uiRequest } from '../support/uiApi';

/**
 * Replacing a team member in a running tournament (issue #18): a request the
 * invited player has not confirmed can be cancelled, which restores the team
 * and frees the invited player; a confirmed one is final.
 */
const organizerName = process.env.E2E_TOURNAMENT_ORGANIZER || 'Blair';

test('an unconfirmed member replacement can be cancelled and requested again', async () => {
  const organizer = await signIn(organizerName);
  const [captain, teammate, rivalCaptain, rivalTeammate, invited] = await signInAll(pickPlayers(5, [organizerName]));
  const stamp = Date.now();
  const tournamentId = await createTournament(organizer, {
    name: `Lifecycle replacement ${stamp}`, mode: 'team',
    definition: buildFormatTemplate('league', englishDefaultNames()), maxParticipants: 2,
  });
  await registerTeams(organizer, tournamentId, [
    { name: `Replacement A ${stamp}`, captain, teammate },
    { name: `Replacement B ${stamp}`, captain: rivalCaptain, teammate: rivalTeammate },
  ]);
  await closePrepareStart(organizer, tournamentId);

  const member = (userId: string) => runSql(
    `SELECT id, team_id, team_position, participation_status AS status FROM ${localStack.tournamentDb}.tournament_participants
     WHERE tournament_id = ${sqlLiteral(tournamentId)} AND user_id = ${sqlLiteral(userId)};`,
  )[0];
  const original = member(teammate.userId);
  const teamId = original.team_id!;
  const requestReplacement = () => uiRequest(organizer, 'POST', '/admin/tournaments/:tournamentId/teams/:teamId/replace-member', {
    params: { tournamentId, teamId }, body: { player_to_replace_id: original.id, new_player_nickname: invited.nickname },
  });
  const cancel = (session = organizer, expectStatus?: number) => uiRequest(
    session, 'DELETE', '/admin/tournaments/:tournamentId/teams/:teamId/replace-member/:participantId',
    { params: { tournamentId, teamId, participantId: original.id! }, expectStatus });
  const confirm = (participantId: string, expectStatus?: number) => uiRequest(
    invited, 'POST', '/tournaments/:tournamentId/participants/:participantId/confirm',
    { params: { tournamentId, participantId }, expectStatus });

  await cancel(organizer, 409);
  await requestReplacement();
  const firstInvitation = member(invited.userId);
  expect([member(teammate.userId).status, firstInvitation.status]).toEqual(['pending_replacement', 'unconfirmed']);

  await cancel(captain, 403);
  await cancel();
  expect(member(teammate.userId)).toEqual(original);
  expect(member(invited.userId)).toBeUndefined();
  await confirm(firstInvitation.id!, 404);

  // The same player can be invited again, and a confirmed replacement is final.
  await requestReplacement();
  await confirm(member(invited.userId).id!);
  await cancel(organizer, 409);
  expect(member(invited.userId)).toMatchObject({ team_id: teamId, team_position: original.team_position, status: 'accepted' });
  expect(member(teammate.userId).status).toBe('replaced');
});
