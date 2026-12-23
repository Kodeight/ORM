import { runSchedulingInvariantTests } from './src/services/schedulingEngine.test.ts';
import { runAuthenticationSecurityTests, runProfileManagementTests } from './src/server/auth.test.ts';
import { runTimetableTests } from './src/services/timetableParser.test.ts';
import { runSessionServiceTests } from './src/services/sessionService.test.ts';
import { runPersistenceIntegrityTests } from './src/services/persistenceIntegrity.test.ts';
import { runGeminiTests } from './src/server/geminiService.test.ts';
import { runApiClientTests } from './src/services/apiClient.test.ts';
import { runGoogleSheetsSecurityTests } from './src/server/googleSheets.test.ts';
import { runTimetableCalendarTests, runTimetableCalendarIntegrationTests } from './src/services/timetableCalendar.test.ts';
import { runPollBackoffTests } from './src/services/pollBackoff.test.ts';
import { runLogoAuditTests } from './src/services/logoAudit.test.ts';
import { runMobileLayoutTests } from './src/services/mobileLayout.test.ts';
import { runSheetsRoutesTests } from './src/server/sheetsRoutes.test.ts';
import { runSheetsSyncTests } from './src/server/sheetsSync.test.ts';
import { runPlanningManageTests } from './src/services/planningManage.test.ts';
import { runSheetsPreviewTests } from './src/services/sheetsPreview.test.ts';
import { runSheetsFormatTests } from './src/services/sheetsFormat.test.ts';
import { runHealthTests } from './src/server/health.test.ts';
import { runJsxImportAuditTests } from './src/services/jsxImportAudit.test.ts';
import { runDashboardStatsTests } from './src/services/dashboardStats.test.ts';
import { runContactAuditTests } from './src/services/contactAudit.test.ts';
import { runThemeAuditTests } from './src/services/themeAudit.test.ts';
import { runTreatmentTests } from './src/server/treatmentRoutes.test.ts';
import { runTaskAcceptanceTests } from './src/server/taskAcceptance.test.ts';
import { runRequestsRenderTests } from './src/components/requests/requestsRender.test.ts';
import { runSecurityAsyncTests, runSecurityTests } from './src/server/security.test.ts';
import { runRoutingTests } from './src/services/routing.test.ts';
import { runHistoryUtilsTests } from './src/services/historyUtils.test.ts';
import { runAgentSystemTests } from './src/server/agentSystem.test.ts';
import { runAiTreatmentEngineTests } from './src/server/aiTreatmentEngine.test.ts';
import { runPlanningExportTests } from './src/services/planningExport.test.ts';
import { runDbFailoverTests } from './src/server/dbFailover.test.ts';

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

  console.log('\n--- Running ODAK Persistence Integrity Regression Tests ---');
  const integrityResults = runPersistenceIntegrityTests();
  for (const log of integrityResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Gemini Intelligence Test Suite (mocked provider) ---');
  const geminiResults = await runGeminiTests();
  for (const log of geminiResults.logs) {
    console.log(log);
  }
  console.log(`Gemini live provider test: ${geminiResults.live}`);

  console.log('\n--- Running ODAK ApiClient Hardening Tests (mocked fetch) ---');
  const apiResults = await runApiClientTests();
  for (const log of apiResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Google Sheets Security & Range Tests ---');
  const sheetsResults = await runGoogleSheetsSecurityTests();
  for (const log of sheetsResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Timetable Calendar Tests ---');
  const calResults = runTimetableCalendarTests();
  for (const log of calResults.logs) {
    console.log(log);
  }
  const calIntResults = runTimetableCalendarIntegrationTests();
  for (const log of calIntResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Polling Backoff Tests ---');
  const backoffResults = await runPollBackoffTests();
  for (const log of backoffResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Logo Audit Tests ---');
  const logoResults = runLogoAuditTests();
  for (const log of logoResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Mobile Layout Tests ---');
  const mobileResults = runMobileLayoutTests();
  for (const log of mobileResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Sheets Import Route Tests (stubbed Google) ---');
  const sheetsRouteResults = await runSheetsRoutesTests();
  for (const log of sheetsRouteResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Sheets Auto-Sync Tests ---');
  const sheetsSyncResults = runSheetsSyncTests();
  for (const log of sheetsSyncResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Planning Management Tests ---');
  const planningResults = runPlanningManageTests();
  for (const log of planningResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK JSX Import Audit ---');
  const jsxResults = runJsxImportAuditTests();
  for (const log of jsxResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Sheets Preview Identity Tests ---');
  const previewResults = runSheetsPreviewTests();
  for (const log of previewResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Sheets Format Tests ---');
  const formatResults = runSheetsFormatTests();
  for (const log of formatResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Integration Health Tests ---');
  const healthResults = await runHealthTests();
  for (const log of healthResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Dashboard Stats Tests ---');
  const dashResults = runDashboardStatsTests();
  for (const log of dashResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK No-Contact Audit ---');
  const contactResults = runContactAuditTests();
  for (const log of contactResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Theme Audit ---');
  const themeResults = runThemeAuditTests();
  for (const log of themeResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Profile Management Tests ---');
  const profileResults = await runProfileManagementTests();
  for (const log of profileResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Treatment Workflow Tests ---');
  const treatmentResults = runTreatmentTests();
  for (const log of treatmentResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Task.md Acceptance Tests ---');
  const taskResults = runTaskAcceptanceTests();
  for (const log of taskResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Requests Render-Order Tests ---');
  const renderResults = runRequestsRenderTests();
  for (const log of renderResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Security Hardening Tests ---');
  const secResults = runSecurityTests();
  for (const log of secResults.logs) {
    console.log(log);
  }
  const secAsyncResults = await runSecurityAsyncTests();
  for (const log of secAsyncResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Page Routing Tests ---');
  const routingResults = runRoutingTests();
  for (const log of routingResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK History (Undo/Redo) Tests ---');
  const historyResults = runHistoryUtilsTests();
  for (const log of historyResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK AI Agent, Matching & Mobile Redesign Tests ---');
  const agentResults = await runAgentSystemTests();
  for (const log of agentResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Automatic Multi-Lesson AI Treatment Engine Tests ---');
  const aiEngineResults = await runAiTreatmentEngineTests();
  for (const log of aiEngineResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Planning Export (JSON / CSV / XLSX) Tests ---');
  const exportResults = runPlanningExportTests();
  for (const log of exportResults.logs) {
    console.log(log);
  }

  console.log('\n--- Running ODAK Dual-Database Failover & Replication Tests (Scenarios A–I) ---');
  const failoverResults = await runDbFailoverTests();
  for (const log of failoverResults.logs) {
    console.log(log);
  }

  const totalPassed = schedResults.passed + authResults.passed + profileResults.passed + timetableResults.passed + sessionResults.passed + integrityResults.passed + geminiResults.passed + apiResults.passed + sheetsResults.passed + calResults.passed + calIntResults.passed + backoffResults.passed + logoResults.passed + mobileResults.passed + sheetsRouteResults.passed + sheetsSyncResults.passed + planningResults.passed + jsxResults.passed + previewResults.passed + formatResults.passed + healthResults.passed + dashResults.passed + contactResults.passed + themeResults.passed + treatmentResults.passed + taskResults.passed + renderResults.passed + secResults.passed + secAsyncResults.passed + routingResults.passed + historyResults.passed + agentResults.passed + aiEngineResults.passed + exportResults.passed + failoverResults.passed;
  const totalFailed = schedResults.failed + authResults.failed + profileResults.failed + timetableResults.failed + sessionResults.failed + integrityResults.failed + geminiResults.failed + apiResults.failed + sheetsResults.failed + calResults.failed + calIntResults.failed + backoffResults.failed + logoResults.failed + mobileResults.failed + sheetsRouteResults.failed + sheetsSyncResults.failed + planningResults.failed + jsxResults.failed + previewResults.failed + formatResults.failed + healthResults.failed + dashResults.failed + contactResults.failed + themeResults.failed + treatmentResults.failed + taskResults.failed + renderResults.failed + secResults.failed + secAsyncResults.failed + routingResults.failed + historyResults.failed + agentResults.failed + aiEngineResults.failed + exportResults.failed + failoverResults.failed;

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
