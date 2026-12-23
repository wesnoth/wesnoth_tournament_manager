/** Unit tests of the tournament type filter. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tournamentTypeCondition } from './tournamentPhaseFormats.js';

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
