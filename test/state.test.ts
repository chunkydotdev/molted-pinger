import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, step, type CheckState, type Outcome, type Transition } from '../src/state.ts';

const T = { failAfter: 3, recoverAfter: 2, slowAfter: 3 };

function run(seq: string, start: CheckState = initialState()): { state: CheckState; transitions: Array<Transition | null> } {
  let state = start;
  const transitions: Array<Transition | null> = [];
  for (const ch of seq) {
    const outcome: Outcome = ch === 'o' ? 'ok' : ch === 's' ? 'slow' : 'fail';
    const r = step(state, outcome, T);
    state = r.state;
    transitions.push(r.transition);
  }
  return { state, transitions };
}

test('down after failAfter consecutive fails, not before', () => {
  assert.equal(run('ff').state.status, 'up');
  const r = run('fff');
  assert.equal(r.state.status, 'down');
  assert.deepEqual(r.transitions, [null, null, 'opened-down']);
});

test('flapping below the threshold never opens an incident', () => {
  const r = run('ffoffoffoffo');
  assert.equal(r.state.status, 'up');
  assert.ok(r.transitions.every((t) => t === null));
});

test('staying down does not re-open', () => {
  const r = run('ffffffff');
  assert.equal(r.transitions.filter((t) => t !== null).length, 1);
});

test('back up after recoverAfter consecutive oks', () => {
  const r = run('fffo');
  assert.equal(r.state.status, 'down');
  const r2 = run('fffoo');
  assert.equal(r2.state.status, 'up');
  assert.equal(r2.transitions.at(-1), 'recovered');
});

test('flapping while down does not recover early or re-alert', () => {
  const r = run('fffofofofo');
  assert.equal(r.state.status, 'down');
  assert.equal(r.transitions.filter((t) => t !== null).length, 1);
});

test('slow after slowAfter consecutive slow results while up', () => {
  assert.equal(run('ss').state.status, 'up');
  const r = run('sss');
  assert.equal(r.state.status, 'slow');
  assert.equal(r.transitions.at(-1), 'opened-slow');
  assert.equal(run('ssoss').state.status, 'up');
});

test('slow to down escalates, and a fail between slows breaks the slow streak', () => {
  const r = run('sssfff');
  assert.equal(r.state.status, 'down');
  assert.deepEqual(r.transitions.filter((t) => t !== null), ['opened-slow', 'escalated']);
  assert.equal(run('ssfss').state.status, 'up');
});

test('down never turns slow: slow results count towards recovery to up', () => {
  const r = run('fffss');
  assert.equal(r.state.status, 'up');
  assert.deepEqual(r.transitions.filter((t) => t !== null), ['opened-down', 'recovered']);
});

test('a slow check recovers only on ok results', () => {
  assert.equal(run('ssso').state.status, 'slow');
  assert.equal(run('sssoso').state.status, 'slow');
  const r = run('sssoo');
  assert.equal(r.state.status, 'up');
  assert.equal(r.transitions.at(-1), 'recovered');
});
