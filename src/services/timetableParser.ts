/**
 * @file timetableParser.ts
 * Parser, validator, and template generator for ODAK Rattrapage School Timetables.
 * Strictly deterministic - supports JSON and CSV formats for levels A1, A2, B1, B2.
 * Handles paired/shared groups (e.g. A1-A / B), effective-dated time changes, and timezone Africa/Algiers.
 */

import { TimetableLesson, TimetableValidationResult, TimetableJSONSchema, TimetableGroupDefinition } from '../types/index.ts';

const VALID_LEVELS = ['A1', 'A2', 'B1', 'B2'];
const FRENCH_DAYS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];

/**
 * Standard date parser in YYYY-MM-DD
 */
export function isValidDateString(dateStr: string): boolean {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(dateStr + 'T12:00:00Z');
  return !isNaN(d.getTime());
}

/**
 * Standard 24h time parser HH:MM
 */
export function isValidTimeString(timeStr: string): boolean {
  if (!timeStr) return false;
  const match = timeStr.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return Boolean(match);
}

/**
 * Format 24h time to standard HH:MM
 */
export function formatTime24h(timeStr: string): string {
  if (!timeStr) return '';
  const match = timeStr.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return timeStr.trim();
  const h = match[1].padStart(2, '0');
  const m = match[2];
  return `${h}:${m}`;
}

/**
 * Derives dayOfWeek (1=Lundi ... 7=Dimanche) and French day name from YYYY-MM-DD
 */
export function getDayInfoFromDate(dateStr: string): { dayOfWeek: number; dayName: string } {
  const d = new Date(dateStr + 'T12:00:00Z');
  const jsDay = d.getUTCDay(); // 0 = Dimanche, 1 = Lundi ... 6 = Samedi
  const dayOfWeek = jsDay === 0 ? 7 : jsDay;
  const dayName = FRENCH_DAYS[jsDay];
  return { dayOfWeek, dayName };
}

/**
 * Adds default duration (e.g. 2 hours) to a 24h start time
 */
export function calculateDefaultEndTime(startTimeStr: string, durationMinutes = 120): string {
  if (!isValidTimeString(startTimeStr)) return '';
  const [h, m] = startTimeStr.split(':').map((x) => parseInt(x, 10));
  const totalM = h * 60 + m + durationMinutes;
  const endH = Math.floor(totalM / 60) % 24;
  const endM = totalM % 60;
  return `${endH.toString().padStart(2, '0')}:${endM.toString().padStart(2, '0')}`;
}

/**
 * Parses shared/paired group labels like "A1-A / B" into individual study groups.
 * Examples:
 *  "A1-A / B" -> ["A1-A", "A1-B"], sharedGroupLabel: "A1-A / B"
 *  "A2A / B" -> ["A2A", "A2B"], sharedGroupLabel: "A2A / B"
 *  "B2E / F" -> ["B2E", "B2F"], sharedGroupLabel: "B2E / F"
 *  "A1-A, A1-B" -> ["A1-A", "A1-B"]
 *  "A1-A" -> ["A1-A"]
 */
export function splitSharedGroups(rawGroupName: string): { individualGroups: string[]; sharedLabel?: string } {
  const trimmed = (rawGroupName || '').trim();
  if (!trimmed) return { individualGroups: [] };

  // Check for slash notation, e.g. "A1-A / B" or "A1-A/B" or "A2A / B"
  if (trimmed.includes('/')) {
    const parts = trimmed.split('/').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const firstGroup = parts[0]; // e.g. "A1-A" or "A2A"
      const result: string[] = [firstGroup];

      for (let i = 1; i < parts.length; i++) {
        const nextPart = parts[i];
        if (nextPart.length === 1 && /[A-Za-z]/.test(nextPart)) {
          // It's a suffix letter, e.g. "B" from "A1-A / B" -> prefix is "A1-"
          const prefixMatch = firstGroup.match(/^(.+?[-_]?)[A-Za-z]$/);
          if (prefixMatch) {
            result.push(`${prefixMatch[1]}${nextPart}`);
          } else {
            result.push(nextPart);
          }
        } else {
          result.push(nextPart);
        }
      }

      return { individualGroups: result, sharedLabel: trimmed };
    }
  }

  // Check for comma or ampersand
  if (trimmed.includes(',') || trimmed.includes('&')) {
    const parts = trimmed.split(/[,&]/).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      return { individualGroups: parts, sharedLabel: trimmed };
    }
  }

  return { individualGroups: [trimmed] };
}

/**
 * Computes effective start time for a lesson given the base time and effective-dated changes
 */
export function computeEffectiveTime(
  lessonDate: string,
  baseTime: string | undefined,
  timeChanges?: Array<{ effective_date: string; time: string }>
): { time: string; isEffectiveChange: boolean; effectiveRule?: { effectiveDate: string; newTime: string } } {
  let finalTime = baseTime ? formatTime24h(baseTime) : '';
  let isEffectiveChange = false;
  let effectiveRule: { effectiveDate: string; newTime: string } | undefined = undefined;

  if (timeChanges && timeChanges.length > 0 && isValidDateString(lessonDate)) {
    // Sort changes by effective_date ascending
    const sorted = [...timeChanges]
      .filter((tc) => tc && isValidDateString(tc.effective_date) && isValidTimeString(tc.time))
      .sort((a, b) => a.effective_date.localeCompare(b.effective_date));

    // Find latest effective change that takes effect on or before lessonDate
    for (const change of sorted) {
      if (lessonDate >= change.effective_date) {
        finalTime = formatTime24h(change.time);
        isEffectiveChange = true;
        effectiveRule = {
          effectiveDate: change.effective_date,
          newTime: finalTime,
        };
      }
    }
  }

  return { time: finalTime, isEffectiveChange, effectiveRule };
}

/**
 * Parse CSV line accounting for quoted commas and escaped quotes
 */
export function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++; // skip escaped quote
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Generates an example JSON timetable template for administrators to download
 */
export function generateExampleJSON(level = 'A1'): string {
  const normLevel = level.toUpperCase();
  const template: TimetableJSONSchema = {
    level: normLevel,
    timezone: 'Africa/Algiers',
    school_session_id: 'sess-sept-2026',
    notes: `Official planning for level ${normLevel} - ODAK Akademie`,
    groups: [
      {
        group_name: `${normLevel}-A`,
        start_time: '18:00',
        time_changes: [
          {
            effective_date: '2026-10-24',
            time: '19:00',
          },
        ],
        lessons: [
          {
            date: '2026-09-07',
            teacher: 'Dr. Aymen',
            lesson: 'Lektion 1 : Einführung & Begrüßung',
            category: 'Lesson',
          },
          {
            date: '2026-09-10',
            teacher: 'Dr. Aymen',
            lesson: 'Lektion 2 : Personalpronomen & Verben',
            category: 'Lesson',
          },
          {
            date: '2026-10-24',
            teacher: 'Dr. Aymen',
            lesson: 'Lektion 10 : Akkusativ & Dativ (Horaire 19h00)',
            category: 'Lesson',
          },
          {
            date: '2026-10-28',
            teacher: 'Dr. Aymen',
            lesson: 'Wiederholung & Testvorbereitung',
            category: 'Revision',
          },
        ],
      },
      {
        group_name: `${normLevel}-B`,
        start_time: '20:00',
        lessons: [
          {
            date: '2026-09-07',
            teacher: 'Dr. Amani',
            lesson: 'Lektion 1 : Einführung & Begrüßung',
            category: 'Lesson',
          },
          {
            date: '2026-09-10',
            teacher: 'Dr. Amani',
            lesson: 'Lektion 2 : Personalpronomen & Verben',
            category: 'Lesson',
          },
        ],
      },
      {
        group_name: `${normLevel}-C / D`,
        start_time: '18:30',
        lessons: [
          {
            date: '2026-09-08',
            teacher: 'Herr Lukas Weber',
            lesson: 'Lektion 1 : Gemeinsame Einführung',
            category: 'Lesson',
          },
        ],
      },
    ],
  };

  return JSON.stringify(template, null, 2);
}

/**
 * Generates an example CSV timetable template for administrators to download
 */
export function generateExampleCSV(level = 'A1'): string {
  const normLevel = level.toUpperCase();
  const rows = [
    'level,group_name,date,start_time,teacher,lesson,category,end_time,time_change_effective_date,time_change_time',
    `${normLevel},${normLevel}-A,2026-09-07,18:00,"Dr. Aymen","Lektion 1 : Einführung & Begrüßung",Lesson,20:00,,`,
    `${normLevel},${normLevel}-A,2026-09-10,18:00,"Dr. Aymen","Lektion 2 : Personalpronomen & Verben",Lesson,20:00,,`,
    `${normLevel},${normLevel}-A,2026-10-24,19:00,"Dr. Aymen","Lektion 10 : Akkusativ & Dativ",Lesson,21:00,2026-10-24,19:00`,
    `${normLevel},${normLevel}-A,2026-10-28,19:00,"Dr. Aymen","Wiederholung & Testvorbereitung",Revision,21:00,,`,
    `${normLevel},${normLevel}-B,2026-09-07,20:00,"Dr. Amani","Lektion 1 : Einführung & Begrüßung",Lesson,22:00,,`,
    `${normLevel},${normLevel}-B,2026-09-10,20:00,"Dr. Amani","Lektion 2 : Personalpronomen & Verben",Lesson,22:00,,`,
    `${normLevel},"${normLevel}-C / D",2026-09-08,18:30,"Herr Lukas Weber","Lektion 1 : Gemeinsame Einführung",Lesson,20:30,,`,
  ];
  return rows.join('\r\n');
}

/**
 * Validates and parses JSON Timetable content
 */
export function parseTimetableJSON(
  jsonText: string,
  expectedSessionId: string,
  expectedLevel: string,
  fileName = 'timetable.json'
): TimetableValidationResult {
  const errors: TimetableValidationResult['errors'] = [];
  const warnings: TimetableValidationResult['warnings'] = [];
  const parsedLessons: TimetableLesson[] = [];
  const detectedGroupsSet = new Set<string>();

  const resultTemplate: TimetableValidationResult = {
    valid: false,
    fileName,
    format: 'json',
    schoolSessionId: expectedSessionId,
    level: expectedLevel,
    groupsCount: 0,
    lessonsCount: 0,
    validRecordsCount: 0,
    duplicateRecordsCount: 0,
    invalidRecordsCount: 0,
    warningsCount: 0,
    groups: [],
    parsedLessons: [],
    errors,
    warnings,
  };

  let data: any;
  try {
    data = JSON.parse(jsonText);
  } catch (err: any) {
    errors.push({
      path: 'root',
      message: `Syntaxe JSON invalide: ${err.message}`,
      fatal: true,
    });
    return resultTemplate;
  }

  if (!data || typeof data !== 'object') {
    errors.push({
      path: 'root',
      message: 'Le document JSON doit être un objet contenant les propriétés "level" et "groups".',
      fatal: true,
    });
    return resultTemplate;
  }

  // 1. Level validation
  const fileLevel = (data.level || '').trim().toUpperCase();
  if (!fileLevel) {
    errors.push({
      path: 'level',
      field: 'level',
      message: 'Propriété "level" manquante dans le document JSON.',
      fatal: true,
    });
  } else if (!VALID_LEVELS.includes(fileLevel) && !fileLevel.startsWith(expectedLevel.toUpperCase())) {
    errors.push({
      path: 'level',
      field: 'level',
      message: `Niveau "${fileLevel}" non pris en charge. Valeurs admises: A1, A2, B1, B2.`,
      fatal: true,
    });
  } else if (!fileLevel.startsWith(expectedLevel.toUpperCase()) && !expectedLevel.toUpperCase().startsWith(fileLevel)) {
    errors.push({
      path: 'level',
      field: 'level',
      message: `Incohérence de niveau: le fichier spécifie "${fileLevel}", mais le niveau sélectionné est "${expectedLevel}".`,
      fatal: true,
    });
  }

  // 2. School Session check (if present in JSON)
  if (data.school_session_id && data.school_session_id.trim() !== expectedSessionId) {
    warnings.push({
      path: 'school_session_id',
      field: 'school_session_id',
      message: `La session dans le fichier ("${data.school_session_id}") sera réassignée à la session active sélectionnée ("${expectedSessionId}").`,
    });
  }

  // 3. Groups validation
  if (!Array.isArray(data.groups) || data.groups.length === 0) {
    errors.push({
      path: 'groups',
      field: 'groups',
      message: 'La propriété "groups" doit être un tableau non vide de groupes d\'étude.',
      fatal: true,
    });
    return resultTemplate;
  }

  const seenIdentityKeys = new Set<string>();

  data.groups.forEach((group: TimetableGroupDefinition, gIndex: number) => {
    const groupPath = `groups[${gIndex}]`;
    if (!group || typeof group !== 'object') {
      errors.push({
        path: groupPath,
        message: `Le groupe #${gIndex + 1} est malformé.`,
        fatal: true,
      });
      return;
    }

    const rawGroupName = (group.group_name || '').trim();
    if (!rawGroupName) {
      errors.push({
        path: `${groupPath}.group_name`,
        field: 'group_name',
        message: `Nom de groupe manquant à l'index ${gIndex}.`,
        fatal: true,
      });
      return;
    }

    const { individualGroups, sharedLabel } = splitSharedGroups(rawGroupName);
    individualGroups.forEach((g) => detectedGroupsSet.add(g));

    if (sharedLabel) {
      warnings.push({
        path: `${groupPath}.group_name`,
        field: 'group_name',
        message: `Groupe partagé détecté: "${rawGroupName}". Les leçons seront associées individuellement à ${individualGroups.join(' et ')} tout en conservant le lien d'origine.`,
      });
    }

    // Check base start_time
    const baseStartTime = group.start_time ? formatTime24h(group.start_time) : '';
    if (group.start_time && !isValidTimeString(group.start_time)) {
      warnings.push({
        path: `${groupPath}.start_time`,
        field: 'start_time',
        message: `Format d'heure de début invalide "${group.start_time}" pour le groupe "${rawGroupName}". Format attendu: HH:MM.`,
      });
    } else if (!group.start_time) {
      warnings.push({
        path: `${groupPath}.start_time`,
        field: 'start_time',
        message: `Aucun horaire de début par défaut pour le groupe "${rawGroupName}". Les leçons sans heure seront marquées "À vérifier".`,
      });
    }

    // Validate time_changes
    if (group.time_changes && Array.isArray(group.time_changes)) {
      group.time_changes.forEach((tc, tcIndex: number) => {
        if (!tc || !isValidDateString(tc.effective_date)) {
          warnings.push({
            path: `${groupPath}.time_changes[${tcIndex}]`,
            message: `Date d'effet invalide "${tc?.effective_date}" pour le groupe "${rawGroupName}".`,
          });
        }
        if (!tc || !isValidTimeString(tc.time)) {
          warnings.push({
            path: `${groupPath}.time_changes[${tcIndex}]`,
            message: `Nouvel horaire invalide "${tc?.time}" pour le groupe "${rawGroupName}".`,
          });
        }
      });
    }

    // Validate lessons
    if (!Array.isArray(group.lessons) || group.lessons.length === 0) {
      warnings.push({
        path: `${groupPath}.lessons`,
        message: `Le groupe "${rawGroupName}" ne contient aucune leçon déclarée.`,
      });
      return;
    }

    group.lessons.forEach((lesson, lIndex: number) => {
      const lessonPath = `${groupPath}.lessons[${lIndex}]`;
      const lessonDate = (lesson.date || '').trim();
      const teacherName = (lesson.teacher || '').trim();
      const lessonTitle = (lesson.lesson || '').trim();
      const category = (lesson.category || 'Lesson').trim();

      if (!isValidDateString(lessonDate)) {
        errors.push({
          path: `${lessonPath}.date`,
          field: 'date',
          message: `Date invalide ou manquante "${lessonDate}" (Groupe ${rawGroupName}, leçon #${lIndex + 1}). Format attendu: YYYY-MM-DD.`,
          fatal: true,
        });
        return;
      }

      if (!teacherName) {
        warnings.push({
          path: `${lessonPath}.teacher`,
          field: 'teacher',
          message: `Enseignant non spécifié le ${lessonDate} pour ${rawGroupName}.`,
        });
      }

      if (!lessonTitle) {
        errors.push({
          path: `${lessonPath}.lesson`,
          field: 'lesson',
          message: `Intitulé de leçon manquant le ${lessonDate} (Groupe ${rawGroupName}).`,
          fatal: true,
        });
        return;
      }

      // Compute effective time
      let lessonStartTime = lesson.start_time ? formatTime24h(lesson.start_time) : '';
      let isEffectiveChange = false;
      let effectiveRule: { effectiveDate: string; newTime: string } | undefined = undefined;

      if (!lessonStartTime) {
        const computed = computeEffectiveTime(lessonDate, baseStartTime, group.time_changes);
        lessonStartTime = computed.time;
        isEffectiveChange = computed.isEffectiveChange;
        effectiveRule = computed.effectiveRule;
      }

      const { dayOfWeek, dayName } = getDayInfoFromDate(lessonDate);
      const endTime = lesson.end_time ? formatTime24h(lesson.end_time) : calculateDefaultEndTime(lessonStartTime);

      let status: 'VALID' | 'NEEDS_REVIEW' = 'VALID';
      let reviewWarning: string | undefined = undefined;

      if (!lessonStartTime) {
        status = 'NEEDS_REVIEW';
        reviewWarning = 'Horaire de début non renseigné.';
      } else if (!teacherName) {
        status = 'NEEDS_REVIEW';
        reviewWarning = 'Enseignant non désigné.';
      }

      // Extract optional lesson number
      const lNumMatch = lessonTitle.match(/(\d+)/);
      const lessonNumber = lNumMatch ? parseInt(lNumMatch[1], 10) : undefined;

      // Expand to each individual group if shared
      individualGroups.forEach((indGroup) => {
        const identityKey = `${expectedSessionId}|${expectedLevel.toUpperCase()}|${indGroup.toUpperCase()}|${lessonDate}|${lessonTitle.toLowerCase()}`;
        if (seenIdentityKeys.has(identityKey)) {
          warnings.push({
            path: lessonPath,
            message: `Doublon détecté: leçon "${lessonTitle}" pour ${indGroup} le ${lessonDate}.`,
          });
          resultTemplate.duplicateRecordsCount++;
          return;
        }
        seenIdentityKeys.add(identityKey);

        const slotId = `tt-${expectedSessionId}-${expectedLevel.toLowerCase()}-${indGroup.toLowerCase()}-${lessonDate}-${Math.random().toString(36).substring(2, 7)}`;

        parsedLessons.push({
          id: slotId,
          schoolSessionId: expectedSessionId,
          level: expectedLevel.toUpperCase(),
          groupId: `grp-${indGroup.toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
          groupName: indGroup,
          sharedGroupLabel: sharedLabel,
          date: lessonDate,
          dayOfWeek,
          dayName,
          startTime: lessonStartTime,
          endTime,
          teacherId: teacherName ? `t-${teacherName.toLowerCase().replace(/[^a-z0-9]/g, '-')}` : 't-unassigned',
          teacherName: teacherName || 'Non assigné',
          lessonNumber,
          lessonTitle,
          category,
          status,
          reviewWarning,
          effectiveTimeChange: effectiveRule,
        });
      });
    });
  });

  resultTemplate.valid = errors.filter((e) => e.fatal).length === 0 && parsedLessons.length > 0;
  resultTemplate.groupsCount = detectedGroupsSet.size;
  resultTemplate.groups = Array.from(detectedGroupsSet).sort();
  resultTemplate.lessonsCount = parsedLessons.length;
  resultTemplate.validRecordsCount = parsedLessons.filter((l) => l.status === 'VALID').length;
  resultTemplate.invalidRecordsCount = errors.filter((e) => e.fatal).length;
  resultTemplate.warningsCount = warnings.length + parsedLessons.filter((l) => l.status === 'NEEDS_REVIEW').length;
  resultTemplate.parsedLessons = parsedLessons;

  return resultTemplate;
}

/**
 * Validates and parses CSV Timetable content
 */
export function parseTimetableCSV(
  csvText: string,
  expectedSessionId: string,
  expectedLevel: string,
  fileName = 'timetable.csv'
): TimetableValidationResult {
  const errors: TimetableValidationResult['errors'] = [];
  const warnings: TimetableValidationResult['warnings'] = [];
  const parsedLessons: TimetableLesson[] = [];
  const detectedGroupsSet = new Set<string>();

  const resultTemplate: TimetableValidationResult = {
    valid: false,
    fileName,
    format: 'csv',
    schoolSessionId: expectedSessionId,
    level: expectedLevel,
    groupsCount: 0,
    lessonsCount: 0,
    validRecordsCount: 0,
    duplicateRecordsCount: 0,
    invalidRecordsCount: 0,
    warningsCount: 0,
    groups: [],
    parsedLessons: [],
    errors,
    warnings,
  };

  if (!csvText || !csvText.trim()) {
    errors.push({
      row: 1,
      message: 'Fichier CSV vide.',
      fatal: true,
    });
    return resultTemplate;
  }

  // Split lines accounting for Windows CRLF and Unix LF
  const rawLines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length < 2) {
    errors.push({
      row: 1,
      message: 'Le fichier CSV doit comporter au moins une ligne d\'en-tête et une ligne de données.',
      fatal: true,
    });
    return resultTemplate;
  }

  // Parse header
  const headerCols = parseCSVLine(rawLines[0]).map((h) => h.toLowerCase().trim());
  const colIndex = {
    level: headerCols.findIndex((h) => h === 'level' || h === 'niveau'),
    group_name: headerCols.findIndex((h) => h === 'group_name' || h === 'group' || h === 'groupe'),
    date: headerCols.findIndex((h) => h === 'date' || h === 'date_cours' || h === 'jour'),
    start_time: headerCols.findIndex((h) => h === 'start_time' || h === 'time' || h === 'heure' || h === 'horaire'),
    teacher: headerCols.findIndex((h) => h === 'teacher' || h === 'enseignant' || h === 'prof' || h === 'professeur'),
    lesson: headerCols.findIndex((h) => h === 'lesson' || h === 'leçon' || h === 'titre' || h === 'sujet' || h === 'cours'),
    category: headerCols.findIndex((h) => h === 'category' || h === 'catégorie' || h === 'type'),
    end_time: headerCols.findIndex((h) => h === 'end_time' || h === 'fin'),
    effective_date: headerCols.findIndex((h) => h === 'time_change_effective_date' || h === 'effective_date'),
    effective_time: headerCols.findIndex((h) => h === 'time_change_time' || h === 'new_time'),
  };

  // Check required columns
  if (colIndex.group_name === -1) {
    errors.push({ row: 1, field: 'group_name', message: 'Colonne "group_name" (ou "groupe") introuvable dans l\'en-tête CSV.', fatal: true });
  }
  if (colIndex.date === -1) {
    errors.push({ row: 1, field: 'date', message: 'Colonne "date" introuvable dans l\'en-tête CSV.', fatal: true });
  }
  if (colIndex.lesson === -1) {
    errors.push({ row: 1, field: 'lesson', message: 'Colonne "lesson" (ou "leçon") introuvable dans l\'en-tête CSV.', fatal: true });
  }

  if (errors.some((e) => e.fatal)) {
    return resultTemplate;
  }

  const seenIdentityKeys = new Set<string>();

  for (let i = 1; i < rawLines.length; i++) {
    const rowNumber = i + 1;
    const line = rawLines[i];
    const cols = parseCSVLine(line);

    // Skip empty lines
    if (cols.length === 0 || cols.every((c) => !c)) continue;

    const rowLevel = colIndex.level !== -1 && cols[colIndex.level] ? cols[colIndex.level].trim().toUpperCase() : expectedLevel.toUpperCase();
    const rawGroupName = colIndex.group_name !== -1 && cols[colIndex.group_name] ? cols[colIndex.group_name].trim() : '';
    const rawDate = colIndex.date !== -1 && cols[colIndex.date] ? cols[colIndex.date].trim() : '';
    const rawTime = colIndex.start_time !== -1 && cols[colIndex.start_time] ? cols[colIndex.start_time].trim() : '';
    const rawTeacher = colIndex.teacher !== -1 && cols[colIndex.teacher] ? cols[colIndex.teacher].trim() : '';
    const rawLesson = colIndex.lesson !== -1 && cols[colIndex.lesson] ? cols[colIndex.lesson].trim() : '';
    const rawCategory = colIndex.category !== -1 && cols[colIndex.category] ? cols[colIndex.category].trim() : 'Lesson';
    const rawEndTime = colIndex.end_time !== -1 && cols[colIndex.end_time] ? cols[colIndex.end_time].trim() : '';
    const effDate = colIndex.effective_date !== -1 && cols[colIndex.effective_date] ? cols[colIndex.effective_date].trim() : '';
    const effTime = colIndex.effective_time !== -1 && cols[colIndex.effective_time] ? cols[colIndex.effective_time].trim() : '';

    // Validate level
    if (rowLevel && !rowLevel.startsWith(expectedLevel.toUpperCase()) && !expectedLevel.toUpperCase().startsWith(rowLevel)) {
      errors.push({
        row: rowNumber,
        field: 'level',
        message: `Ligne ${rowNumber}: Niveau "${rowLevel}" incompatible avec le niveau sélectionné "${expectedLevel}".`,
        fatal: true,
      });
      continue;
    }

    if (!rawGroupName) {
      errors.push({
        row: rowNumber,
        field: 'group_name',
        message: `Ligne ${rowNumber}: Nom de groupe manquant.`,
        fatal: true,
      });
      continue;
    }

    if (!isValidDateString(rawDate)) {
      errors.push({
        row: rowNumber,
        field: 'date',
        message: `Ligne ${rowNumber}: Date invalide "${rawDate}". Format attendu: YYYY-MM-DD.`,
        fatal: true,
      });
      continue;
    }

    if (!rawLesson) {
      errors.push({
        row: rowNumber,
        field: 'lesson',
        message: `Ligne ${rowNumber}: Intitulé de leçon manquant.`,
        fatal: true,
      });
      continue;
    }

    const { individualGroups, sharedLabel } = splitSharedGroups(rawGroupName);
    individualGroups.forEach((g) => detectedGroupsSet.add(g));

    if (sharedLabel && i === 1) {
      warnings.push({
        row: rowNumber,
        field: 'group_name',
        message: `Groupe partagé "${rawGroupName}" détecté. Les leçons sont créées individuellement pour chaque groupe.`,
      });
    }

    // Check effective time
    let startTime = rawTime ? formatTime24h(rawTime) : '';
    let isEffective = false;
    let effectiveRule: { effectiveDate: string; newTime: string } | undefined = undefined;

    if (effDate && effTime && isValidDateString(effDate) && isValidTimeString(effTime)) {
      if (rawDate >= effDate) {
        startTime = formatTime24h(effTime);
        isEffective = true;
        effectiveRule = { effectiveDate: effDate, newTime: startTime };
      }
    }

    const { dayOfWeek, dayName } = getDayInfoFromDate(rawDate);
    const endTime = rawEndTime ? formatTime24h(rawEndTime) : calculateDefaultEndTime(startTime);

    let status: 'VALID' | 'NEEDS_REVIEW' = 'VALID';
    let reviewWarning: string | undefined = undefined;

    if (!startTime) {
      status = 'NEEDS_REVIEW';
      reviewWarning = 'Horaire de début manquant.';
      warnings.push({
        row: rowNumber,
        field: 'start_time',
        message: `Ligne ${rowNumber}: Horaire non précisé pour le groupe "${rawGroupName}". Marqué "À vérifier".`,
      });
    } else if (!rawTeacher) {
      status = 'NEEDS_REVIEW';
      reviewWarning = 'Enseignant non assigné.';
      warnings.push({
        row: rowNumber,
        field: 'teacher',
        message: `Ligne ${rowNumber}: Enseignant non précisé pour le groupe "${rawGroupName}".`,
      });
    }

    const lNumMatch = rawLesson.match(/(\d+)/);
    const lessonNumber = lNumMatch ? parseInt(lNumMatch[1], 10) : undefined;

    individualGroups.forEach((indGroup) => {
      const identityKey = `${expectedSessionId}|${expectedLevel.toUpperCase()}|${indGroup.toUpperCase()}|${rawDate}|${rawLesson.toLowerCase()}`;
      if (seenIdentityKeys.has(identityKey)) {
        warnings.push({
          row: rowNumber,
          field: 'group_name',
          message: `Ligne ${rowNumber}: Doublon ignoré pour le groupe ${indGroup} à la date ${rawDate} ("${rawLesson}").`,
        });
        resultTemplate.duplicateRecordsCount++;
        return;
      }
      seenIdentityKeys.add(identityKey);

      const slotId = `tt-${expectedSessionId}-${expectedLevel.toLowerCase()}-${indGroup.toLowerCase()}-${rawDate}-${Math.random().toString(36).substring(2, 7)}`;

      parsedLessons.push({
        id: slotId,
        schoolSessionId: expectedSessionId,
        level: expectedLevel.toUpperCase(),
        groupId: `grp-${indGroup.toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
        groupName: indGroup,
        sharedGroupLabel: sharedLabel,
        date: rawDate,
        dayOfWeek,
        dayName,
        startTime,
        endTime,
        teacherId: rawTeacher ? `t-${rawTeacher.toLowerCase().replace(/[^a-z0-9]/g, '-')}` : 't-unassigned',
        teacherName: rawTeacher || 'Non assigné',
        lessonNumber,
        lessonTitle: rawLesson,
        category: rawCategory || 'Lesson',
        status,
        reviewWarning,
        effectiveTimeChange: effectiveRule,
      });
    });
  }

  resultTemplate.valid = errors.filter((e) => e.fatal).length === 0 && parsedLessons.length > 0;
  resultTemplate.groupsCount = detectedGroupsSet.size;
  resultTemplate.groups = Array.from(detectedGroupsSet).sort();
  resultTemplate.lessonsCount = parsedLessons.length;
  resultTemplate.validRecordsCount = parsedLessons.filter((l) => l.status === 'VALID').length;
  resultTemplate.invalidRecordsCount = errors.filter((e) => e.fatal).length;
  resultTemplate.warningsCount = warnings.length;
  resultTemplate.parsedLessons = parsedLessons;

  return resultTemplate;
}
