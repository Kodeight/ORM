/**
 * @file sheetsRoutes.test.ts
 * Minimal reproducible tests for the exact failing operation behind
 * POST /api/sheets/import-session (runSheetsImport core, stubbed Google).
 */
import { runSheetsImport } from './sheetsRoutes.ts';
import { SheetsError } from './googleSheets.ts';

export interface SheetsRoutesTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const OK_ROWS = {
  sheetTitle: 'Réponses au formulaire 1',
  rows: [
    { rowNumber: 1, values: ['Horodateur', 'Nom'], isTreated: false, sourceStatus: 'untreated' as const },
    { rowNumber: 2, values: ['2026-10-01', 'Amina'], isTreated: false, sourceStatus: 'untreated' as const },
  ],
};

export async function runSheetsRoutesTests(): Promise<SheetsRoutesTestSummary> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  async function expectSheetsError(
    name: string,
    input: Record<string, unknown>,
    deps: Parameters<typeof runSheetsImport>[1],
    code: string,
    stage: string
  ) {
    try {
      await runSheetsImport(input, deps);
      check(name, false, 'expected throw');
    } catch (err: any) {
      check(
        name,
        err instanceof SheetsError &&
          err.code === code &&
          err.stage === stage &&
          typeof err.requestId === 'string' &&
          err.requestId.startsWith('shr-'),
        `got ${err?.code}/${err?.stage}/${err?.requestId}`
      );
    }
  }

  // 1. Happy path returns rows + source receipt + correlation ID.
  {
    let calls = 0;
    const out = await runSheetsImport(
      { spreadsheetId: 'sheet-1', worksheetName: 'Réponses au formulaire 1', schoolSessionId: 'sess-a' },
      {
        fetchRows: async (id, name) => {
          calls += 1;
          if (id !== 'sheet-1' || name !== 'Réponses au formulaire 1') throw new Error('wrong args');
          return OK_ROWS;
        },
        findSession: async () => ({ id: 'sess-a', spreadsheetId: 'sheet-1' }),
      }
    );
    check(
      'Valid import returns rows, source receipt, and requestId',
      calls === 1 &&
        out.rows.length === 2 &&
        out.source.sheetTitle === 'Réponses au formulaire 1' &&
        out.source.dataRows === 1 &&
        out.requestId.startsWith('shr-')
    );
  }

  // 2. REPRO of the reported production failure: unknown tab → Google 400
  //    becomes SHEETS_INVALID_RANGE at google-fetch stage with a requestId.
  await expectSheetsError(
    'Unknown worksheet reproduces SHEETS_INVALID_RANGE with correlation ID',
    { spreadsheetId: 'sheet-1', worksheetName: 'Demandes Sept26' },
    {
      fetchRows: async () => {
        throw { code: 400, message: 'Unable to parse range: Demandes Sept26' };
      },
    },
    'SHEETS_INVALID_RANGE',
    'google-fetch'
  );

  // 3. Missing worksheet fails in validation BEFORE any Google call.
  {
    let calls = 0;
    await expectSheetsError(
      'Blank worksheet fails validation without Google call',
      { spreadsheetId: 'sheet-1', worksheetName: '   ' },
      {
        fetchRows: async () => {
          calls += 1;
          return OK_ROWS;
        },
      },
      'MISSING_WORKSHEET',
      'validation'
    );
    check('Validation failure performs zero Google calls', calls === 0, `calls=${calls}`);
  }

  // 4. Spreadsheet/session mismatch is detected (409), Google never called.
  {
    let calls = 0;
    await expectSheetsError(
      'Session spreadsheet mismatch returns 409',
      { spreadsheetId: 'sheet-OTHER', worksheetName: 'Réponses au formulaire 1', schoolSessionId: 'sess-a' },
      {
        fetchRows: async () => {
          calls += 1;
          return OK_ROWS;
        },
        findSession: async () => ({ id: 'sess-a', spreadsheetId: 'sheet-1' }),
      },
      'SHEETS_CONFIG_MISMATCH',
      'validation'
    );
    check('Mismatch performs zero Google calls', calls === 0, `calls=${calls}`);
  }

  // 5. Unknown session → 404.
  await expectSheetsError(
    'Unknown session returns 404',
    { spreadsheetId: 'sheet-1', worksheetName: 'X', schoolSessionId: 'sess-ghost' },
    {
      fetchRows: async () => OK_ROWS,
      findSession: async () => null,
    },
    'SESSION_NOT_FOUND',
    'validation'
  );

  // 6. Upstream permission errors keep their code with request context.
  await expectSheetsError(
    'Google 403 keeps code with requestId and stage',
    { spreadsheetId: 'sheet-1', worksheetName: 'Réponses au formulaire 1' },
    {
      fetchRows: async () => {
        throw { code: 403, message: 'The caller does not have permission' };
      },
    },
    'SHEETS_ACCESS_DENIED',
    'google-fetch'
  );

  return { passed, failed, logs };
}
