import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

const time = loadScripts(['src/core/time.js']).JellyfinTizen.time;

test('ms to ticks', () => {
    assert.equal(time.TICKS_PER_MS, 10000);
    assert.equal(time.msToTicks(45000), 450000000);
    assert.equal(time.msToTicks(0.4), 4000);
});

test('ticks to ms floors', () => {
    assert.equal(time.ticksToMs(70068370000), 7006837);
    assert.equal(time.ticksToMs(19999), 1);
});

test('ticks to seconds and seconds to ms', () => {
    assert.equal(time.ticksToSeconds(10000000), 1);
    assert.equal(time.secondsToMs(1.5), 1500);
});
