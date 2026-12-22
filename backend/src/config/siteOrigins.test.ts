/** Unit tests of the tournament links published outside the application. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTournamentUrl } from './siteOrigins.js';

describe('buildTournamentUrl', () => {
  it('links to the site that sent the request', () => {
    assert.equal(buildTournamentUrl('abc', 'https://tournament-test.wesnoth.org'), 'https://tournament-test.wesnoth.org/tournament/abc');
    assert.equal(buildTournamentUrl('abc', 'http://localhost:5173'), 'http://localhost:5173/tournament/abc');
  });

  it('falls back to production for a missing or foreign origin', () => {
    assert.equal(buildTournamentUrl('abc'), 'https://tournament.wesnoth.org/tournament/abc');
    assert.equal(buildTournamentUrl('abc', 'https://tournament.wesnoth.org.example.com'), 'https://tournament.wesnoth.org/tournament/abc');
  });
});
