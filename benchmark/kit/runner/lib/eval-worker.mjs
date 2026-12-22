// Out-of-process worker for `evaluateBounded()` (lib/post-run.mjs).
// Runs `evaluate()` in a separate process group so any synchronous syscall or test-server hang
// can be killed cleanly by the parent runner at the run's wall-clock deadline.
import fs from 'node:fs';
import { evaluate } from './evaluate.mjs';

const [, , inFile, outFile, partialFile] = process.argv;
if (!inFile || !outFile) {
  process.stderr.write('usage: eval-worker.mjs <in.json> <out.json> [partial.json]\n');
  process.exit(2);
}

try {
  const { task, projectDir, baseline, workDir, options } = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const evalOpts = {
    ...(options || {}),
    ...(partialFile
      ? {
          onPassFail: (partial) => {
            try {
              const tmp = `${partialFile}.tmp`;
              fs.writeFileSync(tmp, JSON.stringify({ evaluation: partial }));
              fs.renameSync(tmp, partialFile);
            } catch {
              // best effort
            }
          },
        }
      : {}),
  };
  const evaluation = evaluate(task, projectDir, baseline, workDir, evalOpts);
  fs.writeFileSync(outFile, JSON.stringify({ evaluation }));
} catch (e) {
  const err = e instanceof Error ? (e.stack || e.message) : String(e);
  try {
    fs.writeFileSync(outFile, JSON.stringify({ error: err }));
  } catch {
    // best effort
  }
  process.stderr.write(`${err}\n`);
  process.exit(1);
}
