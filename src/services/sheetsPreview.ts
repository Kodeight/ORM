/**
 * @file sheetsPreview.ts
 * Pure mapping from fetched Google Sheets rows to import-preview rows.
 * Client-safe (no secrets, no network). Physical source-row numbers pass
 * through untouched: filtering or normalization must never renumber records.
 */
import type { ImportPreviewRow } from '../types/index.ts';

export interface SheetApiRow {
  rowNumber: number;
  values: string[];
  isTreated: boolean;
  fillKind?: 'none' | 'white' | 'color';
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
}

export type PreviewRow = ImportPreviewRow & {
  horodateur?: string;
  importCategory: 'NEW' | 'EXISTING' | 'UPDATED' | 'REJECTED';
};

export interface PreviewReport {
  totalRead: number;
  newCount: number;
  existingCount: number;
  updatedCount: number;
  flaggedExceptions: number;
  rows: PreviewRow[];
}

/**
 * Converts raw sheet rows (row 1 = header) into a validated preview report.
 * Row 1 is consumed as the header; every data row keeps its PHYSICAL
 * rowNumber so source identity survives preview, import, and audit.
 */
export function mapSheetRowsToPreview(
  apiRows: SheetApiRow[],
  sessionShortCode: string
): PreviewReport {
  // Row 1 is the header; data starts at physical row 2.
  const dataRows = apiRows.slice(1);

  const rows: PreviewRow[] = dataRows.map((item) => {
    const cols = item.values || [];
    const rowNumber = item.rowNumber;
    const horodateur = cols[0] ? cols[0].trim() : '';
    const studentName = cols[1] ? cols[1].trim() : 'Inconnu';
    const level = cols[3] ? cols[3].trim() : 'A1.2';
    const missedDateLesson = cols[5] ? cols[5].trim() : '';
    const phone = cols[6] ? cols[6].trim() : cols[2] ? cols[2].trim() : '';
    const isTreated = Boolean(item.isTreated);
    const sourceStatus = item.sourceStatus || 'untreated';

    const isValid = Boolean(studentName && studentName !== 'Inconnu' && level);
    const validationErrors: string[] = [];
    if (!studentName || studentName === 'Inconnu') validationErrors.push("Nom de l'élève manquant");
    if (!level) validationErrors.push('Niveau non renseigné');

    let importCategory: PreviewRow['importCategory'] = 'NEW';
    if (!isValid) {
      importCategory = 'REJECTED';
    } else if (isTreated) {
      importCategory = 'EXISTING';
    }

    return {
      rowNumber,
      studentName,
      level,
      missedDate: missedDateLesson.slice(0, 10) || new Date().toISOString().split('T')[0],
      missedLesson: missedDateLesson || 'Cours raté',
      phone: phone || '—',
      schoolSession: sessionShortCode || 'SEPT-26',
      isValid,
      validationErrors,
      isTreated,
      sourceStatus,
      horodateur,
      importCategory,
    };
  });

  return {
    totalRead: rows.length,
    newCount: rows.filter((r) => r.importCategory === 'NEW').length,
    existingCount: rows.filter((r) => r.importCategory === 'EXISTING').length,
    updatedCount: rows.filter((r) => r.importCategory === 'UPDATED').length,
    flaggedExceptions: rows.filter((r) => r.importCategory === 'REJECTED').length,
    rows,
  };
}
