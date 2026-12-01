// The up / slow / down state machine. Pure: no clock, no storage.
export type Status = 'up' | 'slow' | 'down';
export type Outcome = 'ok' | 'slow' | 'fail';
export type Transition = 'opened-down' | 'opened-slow' | 'escalated' | 'recovered';

export interface CheckState {
  status: Status;
  failStreak: number;
  slowStreak: number;
  okStreak: number;
}

export interface Thresholds {
  failAfter: number;
  recoverAfter: number;
  slowAfter: number;
}

export function initialState(): CheckState {
  return { status: 'up', failStreak: 0, slowStreak: 0, okStreak: 0 };
}

export function step(prev: CheckState, outcome: Outcome, t: Thresholds): { state: CheckState; transition: Transition | null } {
  const s: CheckState = { ...prev };
  let transition: Transition | null = null;

  if (outcome === 'fail') {
    s.failStreak++;
    s.slowStreak = 0;
    s.okStreak = 0;
    if (s.status !== 'down' && s.failStreak >= t.failAfter) {
      transition = s.status === 'slow' ? 'escalated' : 'opened-down';
      s.status = 'down';
    }
  } else if (outcome === 'slow') {
    s.failStreak = 0;
    s.slowStreak++;
    if (s.status === 'down') {
      // The expectation is met again. Down never turns slow: it recovers to up first.
      s.okStreak++;
    } else {
      s.okStreak = 0;
      if (s.status === 'up' && s.slowStreak >= t.slowAfter) {
        s.status = 'slow';
        transition = 'opened-slow';
      }
    }
  } else {
    s.failStreak = 0;
    s.slowStreak = 0;
    s.okStreak++;
  }

  if (s.status !== 'up' && transition === null && s.okStreak >= t.recoverAfter) {
    s.status = 'up';
    transition = 'recovered';
    s.okStreak = 0;
    s.slowStreak = 0;
  }
  if (s.status === 'up' && outcome === 'ok') s.okStreak = 0;
  return { state: s, transition };
}
