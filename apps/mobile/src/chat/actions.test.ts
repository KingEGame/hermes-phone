import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isExpired, showStop, timeLeft, toggleMode, wrapSend } from './actions';

describe('composer while the agent is running', () => {
  it('queues by default, steers when asked, and never wraps a slash command', () => {
    assert.equal(wrapSend('поправь тесты', 'queue', true), '/queue поправь тесты');
    assert.equal(wrapSend('поправь тесты', 'steer', true), '/steer поправь тесты');
    assert.equal(wrapSend('/model gpt-6', 'queue', true), '/model gpt-6');
    assert.equal(wrapSend('/stop', 'steer', true), '/stop');
  });

  it('sends plainly when nothing is running', () => {
    assert.equal(wrapSend('привет', 'queue', false), 'привет');
    assert.equal(wrapSend('  привет  ', 'steer', false), 'привет');
    assert.equal(wrapSend('   ', 'queue', true), '');
  });

  it('shows Stop only while working, and the mode toggles', () => {
    assert.equal(showStop(true), true);
    assert.equal(showStop(false), false);
    assert.equal(toggleMode('queue'), 'steer');
    assert.equal(toggleMode('steer'), 'queue');
  });
});

describe('approval deadlines', () => {
  const now = 1_800_000_000_000; // ms

  it('expires on the PC clock, given in seconds', () => {
    assert.equal(isExpired((now + 60_000) / 1000, now), false);
    assert.equal(isExpired((now - 1_000) / 1000, now), true);
    assert.equal(isExpired(null, now), false);
  });

  it('renders the remaining time', () => {
    assert.equal(timeLeft((now + 187_000) / 1000, now), '3:07');
    assert.equal(timeLeft((now - 5_000) / 1000, now), '0:00');
    assert.equal(timeLeft(null, now), '');
  });
});
