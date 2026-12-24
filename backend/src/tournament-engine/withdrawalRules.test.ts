import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderEliminationStandings, orderWithdrawnLast } from './pairingAlgorithms.js';
import { isEntryInPlay, selectSubstituteCandidates, type EntryPosition } from './withdrawalRules.js';

type Latest = NonNullable<EntryPosition['latest']>;
const position = (latest: Partial<Latest> | null, extra: Partial<EntryPosition> = {}): EntryPosition => ({
  entryStatus: 'active',
  hasPendingDirectPass: false,
  latest: latest && {
    phaseStatus: 'in_progress', groupStatus: 'in_progress', format: 'swiss',
    lostBracketSeries: false, hasOpenSeries: false, holdsPendingQualification: false, ...latest,
  },
  ...extra,
});

test('an entry in a running group can withdraw even without a series (bye)', () => {
  assert.equal(isEntryInPlay(position({})), true);
  assert.equal(isEntryInPlay(position({ format: 'single_elimination' })), true);
});

test('an eliminated entry cannot withdraw unless it still plays for third place', () => {
  const lost = { format: 'single_elimination', lostBracketSeries: true };
  assert.equal(isEntryInPlay(position(lost)), false);
  assert.equal(isEntryInPlay(position({ ...lost, hasOpenSeries: true })), true);
});

test('after its group ends only a qualifier of an uncompiled phase is in play', () => {
  assert.equal(isEntryInPlay(position({ groupStatus: 'completed' })), false);
  assert.equal(isEntryInPlay(position({ groupStatus: 'completed', holdsPendingQualification: true })), true);
});

test('a direct pass waiting for its phase can withdraw; a withdrawn entry cannot', () => {
  assert.equal(isEntryInPlay(position(null, { hasPendingDirectPass: true })), true);
  assert.equal(isEntryInPlay(position(null)), false);
  assert.equal(isEntryInPlay(position({ hasOpenSeries: true }, { entryStatus: 'withdrawn' })), false);
});

test('substitutes follow the group order and skip withdrawn and qualified entries', () => {
  const row = (entry_id: string, rank_position: number, extra = {}) =>
    ({ entry_id, rank_position, entry_status: 'active', in_later_phase: false, ...extra });
  const rows = [
    row('fifth', 5), row('first', 1, { in_later_phase: true }), row('third', 3, { entry_status: 'withdrawn' }), row('fourth', 4),
  ];
  assert.deepEqual(selectSubstituteCandidates(rows).map(item => item.entry_id), ['fourth', 'fifth']);
});

test('withdrawn entries rank behind the active ones and keep their own order', () => {
  const rows = ['a', 'b', 'c', 'd'].map(entry_id => ({ entry_id }));
  assert.deepEqual(orderWithdrawnLast(rows, new Set(['a', 'c'])).map(row => row.entry_id), ['b', 'd', 'a', 'c']);
});

test('entries of a cancelled bracket series rank by that round, not as undefeated', () => {
  const rows = ['a', 'b', 'c', 'd'].map(entry_id => ({ entry_id }));
  const ranked = orderEliminationStandings(rows, [
    { round_number: 1, series_role: 'main', loser_entry_id: 'a' },
    { round_number: 1, series_role: 'main', loser_entry_id: 'b' },
    { round_number: 2, series_role: 'main', loser_entry_id: 'd' },
  ]);
  assert.deepEqual(ranked.map(row => row.entry_id), ['c', 'd', 'a', 'b']);
});
