import assert from 'node:assert/strict';
import { repro } from '../../packages/cli/dist/index.js';
import { writerConfig } from './slot-writer-smoke.mjs';

// Use an observed watch with one 13-count update and an unrelated write.
const [config, file, timeline, jar, eulaFile, candidate] = process.argv.slice(2);
const mixin = process.env.MCHD_TEST_OBSERVED_MIXIN;
assert(config && file && timeline && jar && eulaFile && candidate && mixin);
const subject = await writerConfig(config, mixin, false, true);
const result = await repro(subject, { action: 'verify', observed: true, file, timeline, jar, eulaFile,
  replace: 'writer.jar', candidate, repeats: 4, minHits: 2 });
console.log(JSON.stringify(result));
assert.equal(result.outcome, 'verified', result.error);
assert.equal(result.retained, 1);
for (const phase of ['original-full', 'original-minimal', 'candidate-minimal', 'candidate-full']) {
  const batch = result.batches.find(b => b.phase === phase);
  const expected = phase.startsWith('original') ? ['pass', 'fail', 'pass', 'fail'] : Array(4).fill('pass');
  assert.deepEqual(result.trials.filter(t => t.phase === phase).map(t => t.outcome), expected);
  assert.equal(batch.reproductionRate, phase.startsWith('original') ? 0.5 : 0);
  for (const [outcome, index] of Object.entries(batch.examples)) {
    assert.equal(result.trials[index].phase, phase);
    assert.equal(result.trials[index].outcome, outcome);
  }
}
