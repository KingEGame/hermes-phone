import test from 'node:test';
import assert from 'node:assert/strict';
import { draftKey, getDraft, setDraft } from './drafts';

test('draftKey prefers chatId, falls back to session, then "new"', () => {
  assert.equal(draftKey('c1', 's1'), 'c1');
  assert.equal(draftKey(null, 's1'), 's:s1');
  assert.equal(draftKey(null, undefined), 'new');
});

test('drafts are stored per key and survive key switches', () => {
  setDraft('c1', 'hello one');
  setDraft('c2', 'hello two');
  assert.equal(getDraft('c1'), 'hello one');
  assert.equal(getDraft('c2'), 'hello two');
  setDraft('c1', ''); // clearing empties the slot
  assert.equal(getDraft('c1'), '');
  assert.equal(getDraft('c2'), 'hello two');
});
