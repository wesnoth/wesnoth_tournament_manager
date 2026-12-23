/** Unit tests of the tournament type filter and of the type shown in Discord. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeTournamentType, tournamentTypeCondition } from './tournamentPhaseFormats.js';

describe('tournamentTypeCondition', () => {
  it('searches the phases, with the stored summary as fallback', () => {
    assert.deepEqual(tournamentTypeCondition('league').params, ['round_robin', 'league', 'league']);
    assert.deepEqual(tournamentTypeCondition('elimination').params, ['single_elimination', 'elimination', 'swiss_elimination']);
  });

  it('compares any other value with the stored summary only', () => {
    for (const type of ['swiss_elimination', 'constructor']) {
      assert.deepEqual(tournamentTypeCondition(type), { sql: 't.tournament_type = ?', params: [type] });
    }
  });

  it('has one placeholder per parameter', () => {
    for (const type of ['swiss', 'league', 'elimination', 'other']) {
      const { sql, params } = tournamentTypeCondition(type);
      assert.equal(sql.split('?').length - 1, params.length);
    }
  });
});

describe('describeTournamentType', () => {
  const describeFormats = (...formats: Array<'swiss' | 'round_robin' | 'single_elimination'>) =>
    describeTournamentType(formats.map((format, index) => ({ format, order: index + 1 })));

  it('names single-phase formats', () => {
    assert.equal(describeFormats('swiss'), 'Swiss');
    assert.equal(describeFormats('round_robin'), 'League');
    assert.equal(describeFormats('single_elimination'), 'Elimination');
  });

  it('joins combined formats and counts consecutive repeats once', () => {
    assert.equal(describeFormats('round_robin', 'single_elimination'), 'League + Elimination');
    assert.equal(describeFormats('single_elimination', 'single_elimination'), 'Elimination');
    assert.equal(describeFormats('swiss', 'single_elimination', 'single_elimination'), 'Swiss + Elimination');
    assert.equal(describeFormats('swiss', 'round_robin', 'swiss'), 'Swiss + League + Swiss');
  });

  it('follows the playing order, not the order of the list', () => {
    assert.equal(describeTournamentType([
      { format: 'single_elimination', order: 2 },
      { format: 'swiss', order: 1 },
    ]), 'Swiss + Elimination');
  });
});
