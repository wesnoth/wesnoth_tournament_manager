/** Unit tests of the initial seed order of players and teams. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { orderBySeed, type SeedCandidate } from './entrySeeding.js';

const early = new Date('2026-12-01T10:00:00Z');
const late = new Date('2026-12-01T11:00:00Z');
const ids = (candidates: SeedCandidate[]) => orderBySeed(candidates).map((candidate) => candidate.source_id);

describe('orderBySeed', () => {
  it('puts the strongest first, whatever the creation order', () => {
    assert.deepEqual(ids([
      { source_id: 'weak', elo: 2800, created_at: early },
      { source_id: 'strong', elo: 3400, created_at: late },
    ]), ['strong', 'weak']);
  });

  it('compares the decimal strings returned by SUM() as numbers', () => {
    assert.deepEqual(ids([
      { source_id: 'a', elo: '980', created_at: early },
      { source_id: 'b', elo: '2900', created_at: late },
    ]), ['b', 'a']);
  });

  it('breaks ties by creation date and then by id, for any input order', () => {
    const tied = [
      { source_id: 'b', elo: 3000, created_at: late },
      { source_id: 'a', elo: 3000, created_at: late },
      { source_id: 'c', elo: 3000, created_at: early },
    ];
    assert.deepEqual(ids(tied), ['c', 'a', 'b']);
    assert.deepEqual(ids([...tied].reverse()), ['c', 'a', 'b']);
  });

  it('puts entries without a rating last', () => {
    assert.deepEqual(ids([
      { source_id: 'none', elo: null, created_at: early },
      { source_id: 'rated', elo: 1200, created_at: late },
    ]), ['rated', 'none']);
  });
});
