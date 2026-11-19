import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { choiceForLevel, levelForChoice, reasoningLabel, wrapReasoning } from './reasoning';

describe('reasoning levels', () => {
  it('accepts exactly the words the gateway takes (and its off-aliases)', () => {
    for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      assert.equal(wrapReasoning(level), level);
    }
    assert.equal(wrapReasoning('HIGH'), 'high');
    assert.equal(wrapReasoning('  deep '), null); // a stop name is not a level
    assert.equal(wrapReasoning('high '), 'high');
    assert.equal(wrapReasoning('false'), 'none');
    assert.equal(wrapReasoning('disabled'), 'none');
  });

  it('drops typos and empties instead of sending them', () => {
    for (const junk of ['hgih', 'medium-high', '0', '-1', 'true', '']) {
      assert.equal(wrapReasoning(junk), null, junk);
    }
    assert.equal(wrapReasoning(null), null);
    assert.equal(wrapReasoning(undefined), null);
  });

  it('maps the three stops onto low / medium / high', () => {
    assert.equal(levelForChoice('fast'), 'low');
    assert.equal(levelForChoice('normal'), 'medium');
    assert.equal(levelForChoice('deep'), 'high');
    assert.equal(choiceForLevel('low'), 'fast');
    assert.equal(choiceForLevel('medium'), 'normal');
    assert.equal(choiceForLevel('high'), 'deep');
  });

  it('folds the gateway-only levels into the nearest stop without inventing one', () => {
    assert.equal(choiceForLevel('none'), 'fast');
    assert.equal(choiceForLevel('minimal'), 'fast');
    assert.equal(choiceForLevel('xhigh'), 'deep');
    assert.equal(choiceForLevel('max'), 'deep');
    assert.equal(choiceForLevel('ultra'), 'deep');
    // Unknown: show the middle, never a made-up depth label.
    assert.equal(choiceForLevel('nonsense'), 'normal');
    assert.equal(choiceForLevel(null), 'normal');
  });

  it('labels a stop, and says nothing when the level is unknown', () => {
    assert.equal(reasoningLabel('low'), 'Fast');
    assert.equal(reasoningLabel('medium'), 'Normal');
    assert.equal(reasoningLabel('high'), 'Deep');
    assert.equal(reasoningLabel('xhigh'), 'Deep');
    assert.equal(reasoningLabel('max'), 'Deep');
    assert.equal(reasoningLabel('ultra'), 'Deep');
    // The two lowest levels keep their own names instead of posing as the `low` stop.
    assert.equal(reasoningLabel('none'), 'Без размышлений');
    assert.equal(reasoningLabel('minimal'), 'Минимум');
    assert.equal(reasoningLabel('disabled'), 'Без размышлений');
    assert.equal(reasoningLabel('nonsense'), '');
    assert.equal(reasoningLabel(''), '');
    assert.equal(reasoningLabel(null), '');
  });
});
