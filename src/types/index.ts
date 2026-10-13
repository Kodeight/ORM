export type SchoolSessionStatus = 'ACTIVE' | 'UPCOMING' | 'COMPLETED' | 'ARCHIVED';

export interface SchoolSession {
  id: string; // e.g. "sess-sept-2026"
  name: string; // "Session Septembre 2026"
  shortCode: string; // "SEPT-26"
  startDate: string;
  endDate: string;
  status: SchoolSessionStatus;
  totalStudents: number;
  totalRequests: number;
  spreadsheetId?: string;
  worksheetName?: string;
  connectionStatus?: 'NOT_CONFIGURED' | 'CONNECTED' | 'CONNECTION_ERROR';
  lastSyncedAt?: string;
  lastSyncResult?: string;
}

export type RequestStatus =
  | 'NEW'
  | 'READY_FOR_REVIEW'
  | 'NEEDS_REVIEW'
  | 'AWAITING_STUDENT'
  | 'APPROVED'
  | 'CONFIRMED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'UNRESOLVED'
  | 'TREATED';

export type AvailabilityStatus =
  | 'NOT_CHECKED'
  | 'CONTACT_ATTEMPTED'
  | 'AVAILABILITY_CONFIRMED'
  | 'ALTERNATIVE_REQUESTED'
  | 'BOOKING_APPROVED'
  | 'BOOKING_CONFIRMED'
  | 'CANCELLED_BY_STUDENT';

export type ZoomLinkStatus = 'MISSING' | 'READY_TO_SEND' | 'SENT';

export interface Student {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  telegramUsername?: string;
  level: string; // e.g. "A1.1", "A2.2", "B1.1"
  regularGroupId: string; // e.g. "GRP-A1-SOIR-1"
  regularSchedule: string; // e.g. "Mardi & Jeudi 18:00 - 20:00"
  regularTeacherId: string;
  schoolSessionId: string;
}

export interface Teacher {
  id: string;
  fullName: string;
  email: string;
  levels: string[];
  defaultZoomLink?: string;
  activeSessions: string[];
  avatarUrl?: string;
}

export interface TimetableSlot {
  id: string;
  schoolSessionId: string;
  groupId: string;
  groupName: string;
  level: string;
  teacherId: string;
  teacherName: string;
  dayOfWeek: number; // 1 = Monday ... 7 = Sunday
  dayName: string;
  startTime: string; // "18:00"
  endTime: string; // "20:00"
  currentCapacity?: number;
  maxCapacity?: number;
  currentLessonNumber?: number;
  // Extended fields for official planning import
  date?: string; // "2026-09-07"
  lessonTitle?: string;
  lessonNumber?: number;
  category?: string; // "Lesson", "Revision", "Final Test"
  sharedGroupLabel?: string; // e.g. "A1-A / B"
  status?: 'VALID' | 'NEEDS_REVIEW';
  reviewWarning?: string;
  effectiveTimeChange?: {
    effectiveDate: string;
    newTime: string;
  };
  // Manual edit tracking (set only by the lesson-update API, never by imports)
  manualEdit?: boolean;
  updatedAt?: string;
  updatedBy?: string;
  /** Bounded per-lesson change history (latest first). */
  history?: AuditEvent[];
}

export type TimetableLesson = TimetableSlot;

export interface TimetableGroupDefinition {
  group_name: string;
  start_time?: string;
  time_changes?: Array<{
    effective_date: string;
    time: string;
  }>;
  lessons: Array<{
    date: string;
    teacher: string;
    lesson: string;
    category?: string;
    start_time?: string;
    end_time?: string;
  }>;
  // Verified variants found in real planning files (A2/B1/B2 + shared refs):
  // - "name" instead of "group_name", "sessions" instead of "lessons".
  // - "schedule": per-group time rules, e.g. { before_2026-10-24: "18:00",
  //   from_2026-10-24: "19:00" } (A2Z uses { time: null, note } = no time).
  // - "schedule_reference": name of another group whose lessons are shared.
  name?: string;
  sessions?: Array<{
    date: string;
    teacher: string;
    lesson: string;
    category?: string;
    start_time?: string;
    end_time?: string;
  }>;
  schedule?: Record<string, string | null>;
  schedule_reference?: string;
}

export interface TimetableJSONSchema {
  level: string; // "A1" | "A2" | "B1" | "B2"
  timezone?: string; // "Africa/Algiers"
  school_session_id?: string;
  notes?: string;
  groups: TimetableGroupDefinition[];
}

export interface TimetableValidationResult {
  valid: boolean;
  fileName: string;
  format: 'json' | 'csv';
  schoolSessionId: string;
  level: string;
  groupsCount: number;
  lessonsCount: number;
  validRecordsCount: number;
  duplicateRecordsCount: number;
  invalidRecordsCount: number;
  warningsCount: number;
  groups: string[];
  parsedLessons: TimetableLesson[];
  errors: Array<{
    row?: number;
    path?: string;
    field?: string;
    message: string;
    fatal: boolean;
  }>;
  warnings: Array<{
    row?: number;
    path?: string;
    field?: string;
    message: string;
  }>;
}

export interface TimetableImportHistory {
  id: string;
  schoolSessionId: string;
  level: string;
  fileName: string;
  fileFormat: string;
  importMode: 'append' | 'update' | 'replace';
  groupsCount: number;
  lessonsCount: number;
  importedCount: number;
  skippedCount: number;
  updatedCount: number;
  warningsCount: number;
  importedBy: string;
  importedAt: string;
}

export interface MakeUpSlot {
  id: string;
  schoolSessionId: string; // STRICT ISOLATION
  lessonId: string;
  lessonTitle: string; // e.g. "Leçon 4 : Perfekt & Dativ"
  level: string; // "A1.2"
  teacherId: string;
  teacherName: string;
  date: string; // "2026-10-14"
  dayOfWeek: string; // "Mercredi"
  startTime: string; // "18:00"
  endTime: string; // "19:30"
  maxCapacity: number; // Max students for make-up, e.g. 3
  bookedCount: number;
  isActive: boolean;
  notes?: string;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  action: string;
  performedBy: string;
  details: string;
}

export interface MakeUpRequest {
  id: string;
  schoolSessionId: string; // STRICT ISOLATION: e.g. "sess-sept-2026"
  studentId: string;
  studentName: string;
  studentPhone: string;
  studentTelegram?: string;
  level: string;
  regularGroupId: string;
  regularSchedule: string;
  regularTeacherId: string;
  regularTeacherName: string;
  missedLessonNumber: number;
  missedLessonTitle: string;
  missedDate: string;
  reason: string;
  submissionDate: string;
  /** Full original Google Forms Horodateur (date + time as submitted). */
  submittedAtRaw?: string;

  // Statuses
  status: RequestStatus;
  priority: 'NORMAL' | 'HIGH' | 'URGENT';
  availabilityStatus: AvailabilityStatus;
  availabilityNotes?: string;
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
  /** Assigned makeup-session date from a treatment decision (YYYY-MM-DD). */
  scheduledDate?: string;

  // AI analysis (Gemini) — optional intelligence layer, stored separately
  // from authoritative fields. Never the source of truth.
  aiAnalysis?: RequestAIAnalysis;
  
  // Matched / Proposed Booking
  proposedSlotId?: string;
  confirmedSlotId?: string;
  
  // Zoom Follow-up
  zoomLink?: string;
  zoomStatus: ZoomLinkStatus;
  zoomSentAt?: string;
  
  // Audit trail
  auditLog: AuditEvent[];
}

export type ExceptionType =
  | 'MISSING_STUDENT'
  | 'UNMATCHED_STUDENT'
  | 'AMBIGUOUS_LESSON'
  | 'MISSING_SESSION'
  | 'TIMETABLE_CONFLICT'
  | 'CAPACITY_FULL'
  | 'DUPLICATE_REQUEST'
  | 'NO_SLOTS_AVAILABLE'
  | 'SOURCE_CONFLICT';

export interface ExceptionItem {
  id: string;
  requestId: string;
  schoolSessionId: string;
  studentName: string;
  type: ExceptionType;
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  explanation: string;
  submittedInfo: {
    rawStudentName: string;
    rawLesson: string;
    rawDate: string;
    rawPhone?: string;
  };
  suggestedAction: string;
  resolved: boolean;
  resolvedAt?: string;
  resolvedAction?: string;
}

export interface SlotRecommendation {
  slot: MakeUpSlot;
  score: number;
  isEligible: boolean;
  hardConstraintPassed: boolean;
  rejectionReasons: string[];
  reasons: {
    teacherMatch: boolean;
    levelMatch: boolean;
    sessionMatch: boolean;
    timeProximityHours: number;
    hasCapacity: boolean;
    noStudentConflict: boolean;
  };
  explanation: string;
}

export interface ImportPreviewRow {
  rowNumber: number;
  studentName: string;
  level: string;
  missedDate: string;
  missedLesson: string;
  phone: string;
  schoolSession: string;
  isValid: boolean;
  validationErrors: string[];
  isTreated: boolean;
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
}

export interface TelegramTemplate {
  id: string;
  name: string;
  content: string;
}

export const DEFAULT_TELEGRAM_TEMPLATES: TelegramTemplate[] = [
  {
    id: 'tmpl-proposition',
    name: 'Proposition de créneau de rattrapage',
    content: `Bonjour {nom_etudiant} 👋, ici la coordination pédagogique d'ODAK Akademie.

Concernant ta demande de rattrapage pour la {lecon_manquee} :
Nous te proposons la session suivante :
📅 {jour_date}
⏰ {horaire}
👨‍🏫 Enseignant : {nom_professeur}

Est-ce que cet horaire te convient pour assister au cours ? Merci de nous confirmer rapidement afin de bloquer ta place.`,
  },
  {
    id: 'tmpl-zoom',
    name: 'Transmission du lien Zoom',
    content: `Parfait {nom_etudiant} ! Ta place est confirmée pour le rattrapage :
📅 {jour_date} à {horaire}
👨‍🏫 {nom_professeur}

🔗 Voici ton lien Zoom pour rejoindre la session :
{lien_zoom}

Merci d'arriver 5 minutes avant le début du cours. Bon apprentissage avec ODAK Akademie ! 🇩🇪`,
  },
  {
    id: 'tmpl-relance',
    name: 'Relance disponibilité',
    content: `Bonjour {nom_etudiant}, nous attendons toujours ta confirmation pour le rattrapage ({lecon_manquee}) prévu le {jour_date}.
Merci de nous indiquer si tu seras présent ou si tu souhaites un autre créneau.`,
  },
];

// ---------------------------------------------------------------------------
// Gemini AI analysis layer (optional intelligence, never source of truth)
// ---------------------------------------------------------------------------

export type AIAnalysisStatus =
  | 'PENDING'
  | 'ANALYZING'
  | 'AVAILABLE'
  | 'UNAVAILABLE'
  | 'FAILED'
  | 'STALE';

export const AI_ANALYSIS_SCHEMA_VERSION = 1 as const;

/**
 * Structured, server-validated Gemini analysis stored alongside (never inside)
 * the authoritative request fields. Provenance is recorded so the admin can
 * distinguish source facts from AI interpretation.
 */
export interface RequestAIAnalysis {
  requestId: string;
  schoolSessionId: string;
  status: AIAnalysisStatus;
  /** Model identifier that produced the analysis, e.g. "gemini-2.0-flash". */
  model: string;
  schemaVersion: typeof AI_ANALYSIS_SCHEMA_VERSION;
  analyzedAt: string;
  /** Hash of the source fields at analysis time; mismatch means STALE. */
  sourceHash: string;
  summary: string;
  missingInformation: string[];
  ambiguities: string[];
  suggestedQuestions: string[];
  needsManualContact: boolean;
  contactReason?: string;
  retryCount: number;
  /** Machine-readable failure code when status is FAILED/UNAVAILABLE. */
  errorCode?: string;
}

