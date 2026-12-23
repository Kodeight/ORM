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
  /** Bounded per-session sync history (last runs: tab + counts + outcome). */
  syncHistory?: SessionSyncHistoryEntry[];
}

/** One automatic/manual sync run record (no student data, counts only). */
export interface SessionSyncHistoryEntry {
  at: string;
  tab: string;
  inspected: number;
  fresh: number;
  refreshed: number;
  conflicts: number;
  skipped: number;
  outcome: 'synced' | 'skipped' | 'failed';
  errorCode?: string;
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
  email?: string;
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
  isMultiLevelExport?: boolean;
  detectedLevels?: string[];
  levelCounts?: Record<string, number>;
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
  /** Machine-readable ISO timestamp (YYYY-MM-DDTHH:mm:ss.sssZ) when known.
   * Added alongside the locale-formatted `timestamp` so date-based filters
   * (e.g. treatment date) never depend on locale parsing. */
  atISO?: string;
  action: string;
  performedBy: string;
  details: string;
}

export interface ConfirmedLessonAssignment {
  missedIndex: number;
  missedDate: string;
  missedLessonTitle: string;
  missedLessonNumber?: number;
  sourceType: 'lesson' | 'slot';
  lessonId?: string;
  slotId?: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  persistedAt: string;
  rationale?: string;
}

export interface UnresolvedMissedLesson {
  missedIndex: number;
  missedDateRaw?: string;
  missedDate?: string;
  missedLessonTitle?: string;
  missedLessonNumber?: number;
  reasonCode:
    | 'AMBIGUOUS_DATE'
    | 'INVALID_DATE'
    | 'NO_PARSEABLE_DATE'
    | 'NO_LESSON_IN_PLANNING'
    | 'NO_ELIGIBLE_SLOT'
    | 'CAPACITY_FULL'
    | 'STUDENT_CONFLICT'
    | 'AMBIGUOUS_LESSON'
    | 'OUT_OF_SESSION';
  reason: string;
}

export interface AITreatmentUnitDiagnostics {
  missedIndex: number;
  missedDate?: string;
  missedDateRaw?: string;
  missedLessonTitle: string;
  lessonIdentity?: string | null;
  kind: 'RESOLVED' | 'UNRESOLVED';
  reasonCode?: string;
  timetableInSession: number;
  slotsInSession: number;
  levelMatched: number;
  dateMatched: number;
  identityMatched: number;
  excludedMissedDay: number;
  excludedOwnGroupConflict: number;
  excludedTeacherConflict: number;
  excludedCapacity: number;
  excludedStudentConflict: number;
  excludedConstraints: number;
  eligibleCount: number;
  topBlockReasons: string[];
}

export interface AITreatmentDiagnostics {
  sessionId: string;
  sessionShortCode?: string;
  todayISO: string;
  sessionStart?: string;
  sessionEnd?: string;
  groupResolutionState: string;
  resolvedGroups: string[];
  timetableInSession: number;
  slotsInSession: number;
  units: AITreatmentUnitDiagnostics[];
}

export interface AITreatmentState {
  status: 'PROCESSING' | 'PARTIALLY_TREATED' | 'TREATED' | 'FAILED';
  totalMissedCount: number;
  assignedCount: number;
  unresolvedCount: number;
  retryable: boolean;
  startedAt?: string;
  completedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  summary: string;
  diagnostics?: AITreatmentDiagnostics;
}

export interface MakeUpRequest {
  id: string;
  schoolSessionId: string; // STRICT ISOLATION: e.g. "sess-sept-2026"
  studentId: string;
  studentName: string;
  studentPhone: string;
  studentTelegram?: string;
  /** Form-submitted student email, verbatim ('' when the source has no email column). */
  studentEmail?: string;
  level: string;
  regularGroupId: string;
  submittedGroup?: string;
  regularSchedule: string;
  regularTeacherId: string;
  regularTeacherName: string;
  missedLessonNumber: number;
  missedLessonTitle: string;
  missedDate: string;
  /** Source date cell verbatim (trimmed); never truncated or fabricated. */
  missedDateRaw?: string;
  /** Every validated parseable date from the source cell, as YYYY-MM-DD (source order). */
  missedDates?: string[];
  /** Unvalidated heuristic date candidates separated from validatedDates (e.g., uncertain text like "le 12 peut-être"). */
  parsedDateCandidates?: string[];
  /** Validation status of the student's date input. */
  dateValidationStatus?: 'VALID' | 'AMBIGUOUS' | 'INVALID' | 'EMPTY';
  /** Source lesson cell verbatim (trimmed); '' when no lesson column exists. */
  missedLessonRaw?: string;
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

  /** Original Google Sheets physical row number (stable source identity).
   * Set at import from the source row; never renumbered by sync, filters,
   * sorting, or pagination. Displayed as-is in the Requests table. */
  sourceRowNumber?: number;

  /** Stable source identity key for idempotent synchronisation and duplicate prevention. */
  sourceIdentityKey?: string;
  /** Explicit source row identifier if present in the spreadsheet (e.g. response ID). */
  sourceResponseId?: string;

  /** True when no lesson column existed and the stored lesson label derives
   * from the date value. A date is not a lesson: matching and displays
   * must never treat it as lesson content. */
  missedLessonFromDate?: boolean;

  // Multi-lesson AI treatment persistence (one persisted assignment per missed lesson)
  confirmedLessons?: ConfirmedLessonAssignment[];
  unresolvedLessons?: UnresolvedMissedLesson[];
  aiTreatmentState?: AITreatmentState;

  // AI analysis (Gemini) — optional intelligence layer, stored separately
  // from authoritative fields. Never the source of truth.
  aiAnalysis?: RequestAIAnalysis;
  /**
   * AI group-match suggestion, stored separately from the submitted group.
   * Advisory only: never overwrites regularGroupId, never confirms anything.
   */
  groupMatchSuggestion?: {
    candidate: string;
    confidence: number;
    explanation: string;
    suggestedAt: string;
    source: 'deterministic' | 'ai';
  };

  /**
   * Administrator group correction — an explicit manual override of the
   * submitted group text, validated against real Planning groups.
   * Stored separately from submittedGroup (the verbatim Google Forms value
   * is never overwritten). Persisted to the server and survives sync.
   */
  groupCorrection?: {
    correctedGroup: string;   // administrator's corrected group text
    correctedAt: string;      // ISO timestamp
    correctedBy: string;      // administrator who made the correction
    resolvedGroup: string;    // the Planning group this resolved to
  };
  
  // Matched / Proposed Booking
  proposedSlotId?: string;
  confirmedSlotId?: string;
  /**
   * Planning-lesson makeup assignment (alternative to a dedicated slot):
   * the student joins another group's real Planning lesson. Snapshot of
   * the authoritative lesson at confirm time; never invented.
   */
  confirmedLesson?: {
    lessonId: string;
    date: string;
    dayName: string;
    startTime: string;
    endTime: string;
    groupName: string;
    teacherName: string;
    lessonTitle: string;
  };
  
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
  | 'SOURCE_CONFLICT'
  | 'MANUAL_REVIEW';

export interface ExceptionItem {
  id: string;
  requestId: string;
  schoolSessionId: string;
  studentName: string;
  title?: string;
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
  /**
   * Manual-only queue (Task.md §5): true when deliberately sent by an
   * administrator. System diagnostics (import conflicts, auto-detected
   * integrity issues) carry manual:false and never appear in the queue UI.
   * Absent on legacy records — treated as system, never displayed as manual.
   */
  manual?: boolean;
  /** Who sent the manual case (email or display name). */
  sentBy?: string;
  /** When the manual case was sent (locale string). */
  sentAt?: string;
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
  hasGroupConflict?: boolean;
  groupConflictDetail?: string;
}

export interface ImportPreviewRow {
  rowNumber: number;
  studentName: string;
  level: string;
  missedDate: string;
  /** Source date cell verbatim (trimmed); never truncated or fabricated. */
  missedDateRaw?: string;
  /** Every parseable date from the source cell, as YYYY-MM-DD (source order). */
  missedDates?: string[];
  missedLesson: string;
  /** Source lesson cell verbatim (trimmed); '' when no lesson column exists. */
  missedLessonRaw?: string;
  phone: string;
  schoolSession: string;
  isValid: boolean;
  validationErrors: string[];
  isTreated: boolean;
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
  /** Form-submitted email, verbatim ('' when unmapped). */
  studentEmail?: string;
  /** Form-submitted group label, verbatim — never normalized ('' when unmapped). */
  submittedGroup?: string;
  /** Form-submitted absence reason, verbatim ('' when unmapped). */
  reason?: string;
  /** Raw source cell values for this row, untrimmed. */
  rawValues?: string[];
  /** True when any field fell back to the legacy positional index. */
  usedPositionalFallback?: boolean;
  /** Resolved header alias → column index map used for this row. */
  headerMap?: Record<string, number>;
}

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

