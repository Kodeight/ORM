import { runGoogleSheetsSecurityTests } from './src/server/googleSheets.test.ts';
import { runSheetsRoutesTests } from './src/server/sheetsRoutes.test.ts';
import { runSheetsFormatTests } from './src/services/sheetsFormat.test.ts';
import { runSheetsPreviewTests } from './src/services/sheetsPreview.test.ts';
import { runDashboardStatsTests } from './src/services/dashboardStats.test.ts';
import { runSessionServiceTests } from './src/services/sessionService.test.ts';
import { runPersistenceIntegrityTests } from './src/services/persistenceIntegrity.test.ts';
import { runTreatmentTests } from './src/server/treatmentRoutes.test.ts';
import { runTaskAcceptanceTests } from './src/server/taskAcceptance.test.ts';
import { runRequestsRenderTests } from './src/components/requests/requestsRender.test.ts';
import { runSecurityAsyncTests, runSecurityTests } from './src/server/security.test.ts';
import { runRoutingTests } from './src/services/routing.test.ts';
import { runHistoryUtilsTests } from './src/services/historyUtils.test.ts';
import { runPlanningManageTests } from './src/services/planningManage.test.ts';
import { runAgentSystemTests } from './src/server/agentSystem.test.ts';
import { runApiClientTests } from './src/services/apiClient.test.ts';
import { runMobileLayoutTests } from './src/services/mobileLayout.test.ts';
import { runThemeAuditTests } from './src/services/themeAudit.test.ts';
import { runAiTreatmentEngineTests } from './src/server/aiTreatmentEngine.test.ts';

async function main() {
  console.log('--- Running Complete ORM Test Suite ---');
  let totalPassed = 0;
  let totalFailed = 0;

  const fRes = runSheetsFormatTests();
  console.log(`sheetsFormat: ${fRes.passed} passed, ${fRes.failed} failed`);
  totalPassed += fRes.passed;
  totalFailed += fRes.failed;

  const pRes = runSheetsPreviewTests();
  console.log(`sheetsPreview: ${pRes.passed} passed, ${pRes.failed} failed`);
  totalPassed += pRes.passed;
  totalFailed += pRes.failed;

  const dRes = runDashboardStatsTests();
  console.log(`dashboardStats: ${dRes.passed} passed, ${dRes.failed} failed`);
  totalPassed += dRes.passed;
  totalFailed += dRes.failed;

  const sessRes = runSessionServiceTests();
  console.log(`sessionService: ${sessRes.passed} passed, ${sessRes.failed} failed`);
  totalPassed += sessRes.passed;
  totalFailed += sessRes.failed;

  const piRes = runPersistenceIntegrityTests();
  console.log(`persistenceIntegrity: ${piRes.passed} passed, ${piRes.failed} failed`);
  totalPassed += piRes.passed;
  totalFailed += piRes.failed;

  const gsRes = await runGoogleSheetsSecurityTests();
  console.log(`googleSheetsSecurity: ${gsRes.passed} passed, ${gsRes.failed} failed`);
  totalPassed += gsRes.passed;
  totalFailed += gsRes.failed;

  const srRes = await runSheetsRoutesTests();
  console.log(`sheetsRoutes: ${srRes.passed} passed, ${srRes.failed} failed`);
  totalPassed += srRes.passed;
  totalFailed += srRes.failed;

  const trRes = runTreatmentTests();
  console.log(`treatment: ${trRes.passed} passed, ${trRes.failed} failed`);
  totalPassed += trRes.passed;
  totalFailed += trRes.failed;

  const taRes = runTaskAcceptanceTests();
  console.log(`taskAcceptance: ${taRes.passed} passed, ${taRes.failed} failed`);
  totalPassed += taRes.passed;
  totalFailed += taRes.failed;

  const rrRes = runRequestsRenderTests();
  console.log(`requestsRender: ${rrRes.passed} passed, ${rrRes.failed} failed`);
  totalPassed += rrRes.passed;
  totalFailed += rrRes.failed;

  const secRes = runSecurityTests();
  console.log(`security: ${secRes.passed} passed, ${secRes.failed} failed`);
  totalPassed += secRes.passed;
  totalFailed += secRes.failed;

  const secAsyncRes = await runSecurityAsyncTests();
  console.log(`securityAsync: ${secAsyncRes.passed} passed, ${secAsyncRes.failed} failed`);
  totalPassed += secAsyncRes.passed;
  totalFailed += secAsyncRes.failed;

  const routingRes = runRoutingTests();
  console.log(`routing: ${routingRes.passed} passed, ${routingRes.failed} failed`);
  totalPassed += routingRes.passed;
  totalFailed += routingRes.failed;

  const historyRes = runHistoryUtilsTests();
  console.log(`history: ${historyRes.passed} passed, ${historyRes.failed} failed`);
  totalPassed += historyRes.passed;
  totalFailed += historyRes.failed;

  const planningRes = runPlanningManageTests();
  console.log(`planningManage: ${planningRes.passed} passed, ${planningRes.failed} failed`);
  totalPassed += planningRes.passed;
  totalFailed += planningRes.failed;

  const agentRes = await runAgentSystemTests();
  console.log(`agentSystem: ${agentRes.passed} passed, ${agentRes.failed} failed`);
  totalPassed += agentRes.passed;
  totalFailed += agentRes.failed;

  const apiRes = await runApiClientTests();
  console.log(`apiClient: ${apiRes.passed} passed, ${apiRes.failed} failed`);
  totalPassed += apiRes.passed;
  totalFailed += apiRes.failed;

  const mobileRes = runMobileLayoutTests();
  console.log(`mobileLayout: ${mobileRes.passed} passed, ${mobileRes.failed} failed`);
  totalPassed += mobileRes.passed;
  totalFailed += mobileRes.failed;

  const themeRes = runThemeAuditTests();
  console.log(`themeAudit: ${themeRes.passed} passed, ${themeRes.failed} failed`);
  totalPassed += themeRes.passed;
  totalFailed += themeRes.failed;

  const aiEngRes = await runAiTreatmentEngineTests();
  console.log(`aiTreatmentEngine: ${aiEngRes.passed} passed, ${aiEngRes.failed} failed`);
  totalPassed += aiEngRes.passed;
  totalFailed += aiEngRes.failed;

  console.log(`\n========================================`);
  console.log(`TOTAL SUITE RESULTS: ${totalPassed} passed, ${totalFailed} failed`);
  console.log(`========================================`);
  if (totalFailed > 0) process.exit(1);
}

main().catch(err => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
