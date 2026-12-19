// Imported first by every kit entry point so BENCH_* credentials are captured into module memory
// and deleted from process.env before any other module loads or spawns child processes.
import { captureAndScrubBenchEnv } from './bench-env.mjs';

captureAndScrubBenchEnv();
