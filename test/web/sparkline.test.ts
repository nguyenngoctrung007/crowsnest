import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sparkPoints } from '../../web/src/components/sparkPoints.ts';

test('sparkPoints: flat baseline for zeros, empty and negatives, never NaN', () => {
  assert.equal(sparkPoints([], 100, 20), '0,19 100,19');
  assert.equal(sparkPoints([0, 0, 0], 100, 20), '0,19 50,19 100,19');
  assert.equal(sparkPoints([-5, -1], 100, 20), '0,19 100,19');
  assert.equal(sparkPoints([Number.NaN, Infinity, 0], 100, 20), '0,19 50,19 100,19');
});

test('sparkPoints: max scales to the top, zero to the baseline', () => {
  assert.equal(sparkPoints([0, 10, 5], 100, 20), '0,19 50,1 100,10');
  assert.ok(!sparkPoints([1, 2, 3], 90, 30).includes('NaN'));
});

test('sparkPoints: a single value draws a horizontal line', () => {
  assert.equal(sparkPoints([7], 100, 20), '0,1 100,1');
});
