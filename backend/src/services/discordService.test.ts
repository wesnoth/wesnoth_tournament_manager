/** Unit tests of the text limits of the tournament creation message. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appendLinkLine } from './discordService.js';

const url = 'https://tournament.wesnoth.org/tournament/abc';

describe('appendLinkLine', () => {
  it('adds the link as the last line', () => {
    assert.equal(appendLinkLine('Hello', url, 1900), `Hello\n${url}`);
  });

  it('shortens the text, never the link, when the limit is exceeded', () => {
    const message = appendLinkLine('x'.repeat(5000), url, 1900);
    assert.equal(message.length, 1900);
    assert.equal(message.split('\n').at(-1), url);
  });
});
