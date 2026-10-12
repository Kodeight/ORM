import { runSchedulingInvariantTests } from './src/services/schedulingEngine.test.ts';
import { runAuthenticationSecurityTests } from './src/server/auth.test.ts';
import { runTimetableTests } from './src/services/timetableParser.test.ts';
import { runSessionServiceTests } from './src/services/sessionService.test.ts';

async function main() {
  console.log('--- Running ODAK Rattrapage Scheduling Invariant Test Suite ---');
  const schedResults = runSchedulingInvariantTests();
  for (const log of schedResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Rattrapage Authentication & Security Test Suite ---');
  const authResults = await runAuthenticationSecurityTests();
  for (const log of authResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Rattrapage Timetable Import & Validation Test Suite ---');
  const timetableResults = runTimetableTests();
  for (const log of timetableResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Rattrapage School Session Status Date Logic Tests ---');
  const sessionResults = runSessionServiceTests();

  const totalPassed = schedResults.passed + authResults.passed + timetableResults.passed + sessionResults.passed;
  const totalFailed = schedResults.failed + authResults.failed + timetableResults.failed + sessionResults.failed;

  console.log(`\nFinal Test Results: ${totalPassed} passed, ${totalFailed} failed.`);
  if (totalFailed > 0) {
    process.exit(1);
  } else {
    console.log('All scheduling invariants, session date logic, and authentication security tests passed successfully.');
  }
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
