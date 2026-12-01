// `runSetup` and `runDoctor` for the tests, with one rule checked on every call:
// a report says `ready: true` exactly when the command exits 0. Every test that sets up a
// scenario goes through here, so the rule is checked in every scenario the suite builds.
import assert from 'node:assert/strict';
import { runDoctor as realDoctor, runSetup as realSetup, type DoctorOptions, type SetupOptions } from '../src/setup.ts';

/** `ready` and the exit code say the same thing. Also for the JSON a command printed. */
export function assertReadyAgrees(report: { ready?: unknown; steps?: unknown }, exitCode: number | null, what: string): void {
  assert.equal(typeof report.ready, 'boolean', `${what} has a ready field`);
  assert.equal(report.ready, exitCode === 0, `${what} says ready ${String(report.ready)} and exits ${String(exitCode)}:\n${JSON.stringify(report.steps, null, 1)}`);
}

export async function runSetup(opts: SetupOptions): ReturnType<typeof realSetup> {
  const r = await realSetup(opts);
  assertReadyAgrees(r.report, r.exitCode, 'setup');
  return r;
}

export async function runDoctor(opts: DoctorOptions): ReturnType<typeof realDoctor> {
  const r = await realDoctor(opts);
  assertReadyAgrees(r.report, r.exitCode, 'doctor');
  return r;
}
