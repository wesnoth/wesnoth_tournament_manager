/** Unit tests of the delivery mode: what is sent, logged or skipped. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import axios from 'axios';
import { validateSecurityConfig } from '../config/securityConfig.js';
import { getDiscordMode, simulatedThreadId } from '../config/discordMode.js';
import discordService from './discordService.js';

const previous = { ...process.env };
let post: ReturnType<typeof mock.method>;
let log: string[];

beforeEach(() => {
  // Any request would reach this mock, so no test can contact Discord.
  post = mock.method(axios, 'post', async () => ({ data: { id: '1' } }));
  log = [];
  mock.method(console, 'log', (...parts: unknown[]) => { log.push(parts.join(' ')); });
});

afterEach(() => {
  mock.restoreAll();
  for (const name of ['DISCORD_ENABLED', 'NODE_ENV', 'JWT_SECRET', 'TEST_MODE']) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});

describe('Discord delivery mode', () => {
  it('is disabled for a missing or unknown value', () => {
    for (const value of ['', 'false', 'Simulate', 'yes']) {
      process.env.DISCORD_ENABLED = value;
      assert.equal(getDiscordMode(), 'disabled');
    }
    delete process.env.DISCORD_ENABLED;
    assert.equal(getDiscordMode(), 'disabled');
  });

  it('does not accept simulate in production, but does in TEST', () => {
    process.env.DISCORD_ENABLED = 'simulate';
    process.env.JWT_SECRET = 'unit-test-secret-of-more-than-32-characters';
    delete process.env.TEST_MODE;
    process.env.NODE_ENV = 'production';
    assert.throws(() => validateSecurityConfig(1), /DISCORD_ENABLED=simulate is not allowed/);
    assert.equal(getDiscordMode(), 'disabled');

    process.env.DISCORD_ENABLED = 'true';
    assert.doesNotThrow(() => validateSecurityConfig(1));
    assert.equal(getDiscordMode(), 'live');

    process.env.NODE_ENV = 'test';
    process.env.DISCORD_ENABLED = 'simulate';
    assert.doesNotThrow(() => validateSecurityConfig(1));
    assert.equal(getDiscordMode(), 'simulate');
  });

  it('logs a readable thread and returns its simulated id without sending', async () => {
    process.env.DISCORD_ENABLED = 'simulate';
    const id = await discordService.createTournamentThread(
      'abc', 'My cup', 'League + Elimination', 'https://example.org/tournament/abc', 'Blair', 'Line one\nLine two');
    assert.equal(id, simulatedThreadId('abc'));
    assert.equal(post.mock.callCount(), 0);
    const text = log.join('\n');
    assert.match(text, /My cup \[League \+ Elimination\]/);
    assert.match(text, /Line one\n.*Line two/);
    assert.match(text, /https:\/\/example\.org\/tournament\/abc/);
  });

  it('logs messages for simulated and real threads without sending', async () => {
    process.env.DISCORD_ENABLED = 'simulate';
    for (const thread of [simulatedThreadId('abc'), '123456789012345678']) {
      assert.equal(await discordService.postTournamentCancelled(thread, 'My cup', 'Blair'), true);
    }
    assert.equal(post.mock.callCount(), 0);
    assert.match(log.join('\n'), /Tournament Cancelled[\s\S]*Cancelled by: Blair/);
  });

  it('sends nothing to a simulated thread after switching to live', async () => {
    process.env.DISCORD_ENABLED = 'true';
    assert.equal(await discordService.postTournamentCancelled(simulatedThreadId('abc'), 'My cup', 'Blair'), false);
    assert.equal(post.mock.callCount(), 0);
  });

  it('neither sends nor simulates when disabled', async () => {
    process.env.DISCORD_ENABLED = 'false';
    assert.equal(await discordService.createTournamentThread('abc', 'My cup', 'Swiss', 'https://example.org'), '');
    assert.equal(await discordService.publishDiscordMessage('1', { content: 'secret text' }), false);
    assert.equal(post.mock.callCount(), 0);
    assert.doesNotMatch(log.join('\n'), /secret text/);
  });
});
