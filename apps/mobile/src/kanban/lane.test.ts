import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRequestLane } from './lane';

describe('board request lane', () => {
  it('keeps one request at a time and lets the newest win', () => {
    const lane = createRequestLane();
    const first = lane.begin()!;
    assert.equal(first.isCurrent(), true);
    assert.equal(lane.busy, true);

    const second = lane.begin()!;
    assert.equal(first.signal.aborted, true, 'the board we left is cancelled');
    assert.equal(first.isCurrent(), false, 'and its late answer must be ignored');
    assert.equal(second.isCurrent(), true);
    assert.equal(second.signal.aborted, false);
  });

  it('blur cancels the request but leaves the lane usable', () => {
    const lane = createRequestLane();
    const ticket = lane.begin()!;
    lane.cancel();
    assert.equal(ticket.signal.aborted, true);
    assert.equal(ticket.isCurrent(), false);
    assert.equal(lane.busy, false);
    assert.equal(lane.disposed, false);

    const again = lane.begin()!;
    assert.equal(again.signal.aborted, false, 'coming back to the tab loads again');
  });

  it('unmount aborts in flight and refuses every later request', () => {
    const lane = createRequestLane();
    const ticket = lane.begin()!;
    lane.dispose();
    assert.equal(ticket.signal.aborted, true);
    assert.equal(ticket.isCurrent(), false);
    assert.equal(lane.disposed, true);
    assert.equal(lane.begin(), null, 'nothing may be sent after unmount');
    assert.equal(lane.busy, false);
  });

  it('a finished request leaves the lane ready for the next load', () => {
    const lane = createRequestLane();
    const one = lane.begin()!;
    const two = lane.begin()!;
    assert.equal(one.isCurrent(), false);
    assert.equal(two.isCurrent(), true);
    assert.equal(lane.disposed, false);
  });
});
