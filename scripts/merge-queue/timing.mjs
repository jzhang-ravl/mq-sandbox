// Waits used by Merge queue control, in one place so tests can shorten them.
export const ControlTiming = {
  pollMs: 10_000,
  maxWaitMs: 5 * 60_000,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
