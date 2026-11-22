/** @file Metadata-only notification regressions; no provider, SMTP or extension installation is used. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunNotifications } from '../runNotifications';

/** Continuations retain a run identity, and duplicate terminal evidence cannot create another notification. */
test('logical run emits once and acknowledges only persisted evidence', () => {
    const runs = new RunNotifications();
    runs.begin('main:first');
    runs.begin('main:ignored-continuation', true);
    runs.end('succeeded');
    runs.end('failed');
    const first = runs.pending();
    assert.equal(first.length, 1);
    assert.equal(first[0].target, 'main:first');
    assert.equal(first[0].status, 'succeeded');
    first[0].target = 'mutated-copy';
    assert.equal(runs.pending()[0].target, 'main:first');
    runs.acknowledge('other');
    assert.equal(runs.pending().length, 1);
    runs.acknowledge(first[0].runId);
    assert.deepEqual(runs.pending(), []);
});

/** An unexpected interruption is not success, failure, cancellation or an instruction to replay a task. */
test('unknown execution never fabricates a completion event', () => {
    const runs = new RunNotifications();
    runs.begin('parallel:first');
    runs.unknown();
    runs.end('succeeded');
    assert.deepEqual(runs.pending(), []);
    runs.begin('parallel:second');
    runs.end('cancelled');
    assert.equal(runs.pending()[0].status, 'cancelled');
});

/** Memory is capped and expiry is enforced on reads even without any subsequent completed run. */
test('pending run metadata is bounded and expires after the replay window', t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const runs = new RunNotifications();
    for (let i = 0; i < 105; i++) {
        runs.begin('main:' + i);
        runs.end('succeeded');
    }
    assert.equal(runs.pending().length, 100);
    assert.equal(runs.pending()[0].target, 'main:5');
    now += 86_400_001;
    assert.deepEqual(runs.pending(), []);
});
