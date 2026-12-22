import { expect, test } from '@playwright/test';
import { buildFormatTemplate } from '../../frontend/src/utils/tournamentFormatTemplates';
import { signIn, uiRequest } from '../support/uiApi';
import {
  createTournament, englishDefaultNames, entriesBySeed, participants, pickPlayers, registerTeams, signInAll,
} from '../support/tournamentLifecycle';

/**
 * Teams are seeded by the combined ELO of their members, not by creation order.
 *
 * The teams register from the weakest to the strongest, so creation order would
 * give exactly the opposite seeds. The weakest team also has a replacement
 * awaiting confirmation by the strongest player: until the substitute is
 * accepted the replaced member still counts, so the team stays last and is not
 * excluded.
 */
const organizerName = process.env.E2E_TOURNAMENT_ORGANIZER || 'Blair';

test('teams are seeded by combined ELO', async () => {
  const organizer = await signIn(organizerName);
  const [substitute, ...ranked] = pickPlayers(7, [organizerName]);
  const members = await signInAll(ranked);
  const stamp = Date.now();
  const [strong, middle, weak] = ['strong', 'middle', 'weak'].map((label, index) => ({
    name: `Seeding ${label} ${stamp}`, captain: members[index * 2], teammate: members[index * 2 + 1],
  }));

  const tournamentId = await createTournament(organizer, {
    name: `Lifecycle team seeding ${stamp}`, mode: 'team',
    definition: buildFormatTemplate('league', englishDefaultNames()), maxParticipants: 3,
  });
  await registerTeams(organizer, tournamentId, [weak, middle, strong]);
  await uiRequest(organizer, 'POST', '/tournaments/:id/close-registration', { params: { id: tournamentId }, body: {} });

  const replaced = (await participants(tournamentId)).find((row) => row.user_id === weak.teammate.userId)!;
  await uiRequest(organizer, 'POST', '/admin/tournaments/:tournamentId/teams/:teamId/replace-member', {
    params: { tournamentId, teamId: replaced.team_id! },
    body: { player_to_replace_id: replaced.id, new_player_nickname: substitute },
  });
  await uiRequest(organizer, 'POST', '/tournaments/:id/prepare', { params: { id: tournamentId } });

  expect([...entriesBySeed(tournamentId)].map(([seed, entry]) => [seed, entry.name]))
    .toEqual([[1, strong.name], [2, middle.name], [3, weak.name]]);
});
