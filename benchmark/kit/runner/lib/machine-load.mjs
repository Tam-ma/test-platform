// How busy the computer was during a run: the 1-minute load average at the start and every 20 s.
import os from 'node:os';

const now = () => Number(os.loadavg()[0].toFixed(2));

export function loadRecord(load = now()) {
  return { cores: os.cpus().length, start: load, end: load, mean: load, max: load, samples: 1 };
}

/** Adds one reading to the record. */
export function loadSample(r, load = now()) {
  r.mean = Number(((r.mean * r.samples + load) / (r.samples + 1)).toFixed(2));
  r.samples += 1;
  r.max = Math.max(r.max, load);
  r.end = load;
  return r;
}
