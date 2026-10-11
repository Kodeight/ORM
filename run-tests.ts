import { runSchedulingInvariantTests } from './src/services/schedulingEngine.test';

console.log('--- Running ODAK Rattrapage Scheduling Invariant Test Suite ---');
const { passed, failed, logs } = runSchedulingInvariantTests();

for (const log of logs) {
  console.log(log);
}

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log('All scheduling invariants verified successfully.');
}
