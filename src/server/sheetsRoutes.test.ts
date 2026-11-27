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
      { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: 'Réponses au formulaire 1', schoolSessionId: 'sess-a' },
      {
        fetchRows: async (id, name) => {
          calls += 1;
          if (id !== '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c' || name !== 'Réponses au formulaire 1') throw new Error('wrong args');
          return OK_ROWS;
        },
        findSession: async () => ({ id: 'sess-a', spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c' }),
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
    { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: 'Demandes Sept26' },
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
      { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: '   ' },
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

  // 4. Explicit request values win over saved session config (no silent
  // substitution, no blocking): the UI shows exactly what will be used.
  {
    let calls = 0;
    let seenArgs: Array<[string, string]> = [];
    const out = await runSheetsImport(
      { spreadsheetId: '9zY8xW7vU6tS5rR4qQ3pP2oO1nN0mM9lL8kK7jJ6iH5gF', worksheetName: 'Réponses au formulaire 1', schoolSessionId: 'sess-a' },
      {
        fetchRows: async (id, name) => {
          calls += 1;
          seenArgs.push([id, name]);
          return OK_ROWS;
        },
        findSession: async () => ({ id: 'sess-a', spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c' }),
      }
    );
    check(
      'Explicit request values are used as-is (session mismatch is diagnostic)',
      calls === 1 &&
        seenArgs[0][0] === '9zY8xW7vU6tS5rR4qQ3pP2oO1nN0mM9lL8kK7jJ6iH5gF' &&
        out.rows.length === 2 &&
        out.requestId.startsWith('shr-')
    );
  }

  // 5. Unknown session → 404.
  await expectSheetsError(
    'Unknown session returns 404',
    { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: 'X', schoolSessionId: 'sess-ghost' },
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
    { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: 'Réponses au formulaire 1' },
    {
      fetchRows: async () => {
        throw { code: 403, message: 'The caller does not have permission' };
      },
    },
    'SHEETS_ACCESS_DENIED',
    'google-fetch'
  );

  // 7. Placeholder spreadsheet ID fails in validation with zero Google calls.
  {
    let calls = 0;
    await expectSheetsError(
      'Placeholder spreadsheet ID rejected before Google call',
      { spreadsheetId: 'your_google_spreadsheet_id', worksheetName: 'Class Data' },
      {
        fetchRows: async () => {
          calls += 1;
          return OK_ROWS;
        },
      },
      'SHEETS_PLACEHOLDER_ID',
      'validation'
    );
    check('Placeholder performs zero Google calls', calls === 0, `calls=${calls}`);
  }

  // 8. Session fallback: resolves spreadsheetId from session when omitted in request.
  {
    let calls = 0;
    const out = await runSheetsImport(
      { worksheetName: 'Réponses au formulaire 1', schoolSessionId: 'sess-a' },
      {
        fetchRows: async (id, name) => {
          calls += 1;
          if (id !== '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c') throw new Error('wrong id');
          return OK_ROWS;
        },
        findSession: async () => ({ id: 'sess-a', spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c' }),
      }
    );
    check(
      'Omitted spreadsheetId resolves from session record',
      calls === 1 && out.rows.length === 2 && out.requestId.startsWith('shr-')
    );
  }

  // 9. Completely empty spreadsheet ID returns MISSING_SPREADSHEET_ID (not placeholder error).
  await expectSheetsError(
    'Empty spreadsheet ID returns MISSING_SPREADSHEET_ID',
    { spreadsheetId: '', worksheetName: 'Réponses au formulaire 1' },
    {
      fetchRows: async () => OK_ROWS,
    },
    'MISSING_SPREADSHEET_ID',
    'validation'
  );

  // 10. Worksheet name is optional: blank tab resolves the first tab via
  // inventory and reports the fallback honestly (no invented names).
  {
    const out = await runSheetsImport(
      { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: '   ' },
      {
        fetchRows: async (_id, name) => {
          if (name !== 'Premier Onglet') throw new Error('wrong tab: ' + name);
          return OK_ROWS;
        },
        listTabs: async () => ({ worksheets: ['Premier Onglet', 'Second'] }),
      }
    );
    check(
      'Blank worksheet falls back to first tab with honest flag',
      out.rows.length === 2 &&
        out.worksheetRequested === '' &&
        out.worksheetResolved === 'Réponses au formulaire 1' &&
        out.worksheetFallback === true,
      JSON.stringify({ req: out.worksheetRequested, res: out.worksheetResolved, fb: out.worksheetFallback })
    );
  }

  // 11. Requested tab that fails to read retries the first tab once.
  {
    let calls = 0;
    const out = await runSheetsImport(
      { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: 'Ancien Nom' },
      {
        fetchRows: async (_id, name) => {
          calls += 1;
          if (name === 'Ancien Nom') throw { code: 400, message: 'Unable to parse range: Ancien Nom' };
          return OK_ROWS;
        },
        listTabs: async () => ({ worksheets: ['Réponses au formulaire 1', 'Ancien Nom'] }),
      }
    );
    check(
      'Unreadable tab falls back to first readable tab',
      calls === 2 && out.worksheetFallback === true && out.rows.length === 2,
      `calls=${calls}`
    );
  }

  // 12. Empty inventory still fails honestly (no tabs to fall back to).
  await expectSheetsError(
    'Spreadsheet with zero tabs reports honestly',
    { spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c', worksheetName: '' },
    {
      fetchRows: async () => OK_ROWS,
      listTabs: async () => ({ worksheets: [] }),
    },
    'MISSING_WORKSHEET',
    'validation'
  );

  // 13. Whitespace-only schoolSessionId is treated as omitted (no SESSION_NOT_FOUND).
  {
    const out = await runSheetsImport(
      {
        spreadsheetId: '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c',
        worksheetName: 'Réponses au formulaire 1',
        schoolSessionId: '   ',
      },
      {
        fetchRows: async () => OK_ROWS,
        findSession: async () => null,
      }
    );
    check('Whitespace schoolSessionId does not fail import', out.rows.length === 2);
  }

  return { passed, failed, logs };
}

