export type SchoolSessionStatus = 'ACTIVE' | 'UPCOMING' | 'ARCHIVED';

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
  currentCapacity: number;
  maxCapacity: number;
  currentLessonNumber: number;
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
  
  // Statuses
  status: RequestStatus;
  priority: 'NORMAL' | 'HIGH' | 'URGENT';
  availabilityStatus: AvailabilityStatus;
  availabilityNotes?: string;
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
  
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
  | 'NO_SLOTS_AVAILABLE';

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

