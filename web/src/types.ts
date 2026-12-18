export type RoutineType = 'MEDICINE' | 'WATER' | 'BP' | 'SUGAR' | 'WALK' | 'WELLBEING';
export type ConsentStatus = 'PENDING' | 'GRANTED' | 'DECLINED' | 'REVOKED';

export interface User {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  whatsappAlerts: boolean;
  middaySummary: boolean;
  timezone: string | null;
  plan: PlanInfo;
}

export interface PlanInfo {
  plan: 'FREE' | 'BASIC' | 'PREMIUM';
  active: boolean; // reminders run (trial or paid)
  premium: boolean; // Premium features open (Premium or trial)
  trial: boolean;
  trialDaysLeft: number;
  renewsAt: string | null;
  basicInr: number;
  premiumInr: number;
  parents: number;
  monthlyInr: number;
  maxParents: number;
}

export interface VoiceClip {
  id: string;
  label: string;
  seconds: number;
  mime: string;
  createdAt: string;
  author: string;
  routines: { id: string; name: string }[];
}

export interface CheckIns {
  ideas: string[];
  recent: { id: string; text: string; from: string; voice: string | null; answer: 'good' | 'okay' | 'low' | null; answeredAt: string | null; createdAt: string }[];
}

export interface Memory {
  id: string;
  kind: 'HEALTH' | 'HABIT' | 'PREFERENCE';
  text: string;
  evidence: { at: string; quote: string }[];
  status: 'SUGGESTED' | 'KEPT';
}

export interface ParentSummary {
  id: string;
  name: string;
  relationship: string;
  phone: string;
  consentStatus: ConsentStatus;
  timezone: string;
  language?: Language;
}

export type Frequency = 'DAILY' | 'WEEKLY' | 'INTERVAL' | 'MONTHLY';

export interface ScheduleFields {
  frequency: Frequency;
  daysOfWeek: number[];
  intervalDays: number | null;
  dayOfMonth: number | null;
}

export interface CareFields {
  followUpMinutes: number | null;
  alertAfterMinutes: number | null;
}

export interface Routine extends ScheduleFields, CareFields {
  id: string;
  medicineId: string | null;
  voiceClipId: string | null;
  message: string | null;
  type: RoutineType;
  name: string;
  timeOfDay: string;
  startDate: string | null;
  target: number | null;
  active: boolean;
}

export interface RoutineInput extends ScheduleFields, CareFields {
  type: RoutineType;
  medicineId?: string | null;
  /** The child's own words; empty means the standard wording. */
  message?: string | null;
  name: string;
  timeOfDay: string;
  target?: number | null;
}

export interface AppNotification {
  id: string;
  kind: 'NOT_DONE' | 'RESOLVED' | 'SILENCE' | 'HELP' | 'REPORT' | 'SYMPTOM' | 'REFILL' | 'APPOINTMENT' | 'TEAM' | 'DAILY' | 'CHECKIN' | 'MIDDAY' | 'VOICE' | 'SPECIAL_DAY' | 'NEED' | 'SAID';
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
  whatsappAt: string | null;
  parentId: string;
  parent: { name: string };
}

export type ScheduleStatus = 'planned' | 'upcoming' | 'waiting' | 'done' | 'not_done' | 'no_response';

export interface WeekSchedule {
  weekStart: string;
  weekEnd: string;
  today: string;
  days: {
    date: string;
    items: {
      routineId: string;
      occurrenceId: string | null;
      name: string;
      type: RoutineType;
      time: string;
      status: ScheduleStatus;
      sentAt: string | null;
      followUpAt: string | null;
      respondedAt: string | null;
      childAlertedAt: string | null;
      note: string | null;
    }[];
  }[];
  routines: { id: string; name: string; type: RoutineType; time: string; schedule: string }[];
  totals: { reminders: number; sent: number; done: number; notDone: number; noResponse: number; waiting: number; ahead: number; followUps: number; childAlerts: number };
}

export type TodayStatus = 'upcoming' | 'waiting' | 'done' | 'not_done' | 'no_response' | 'not_today';

export interface Today {
  parent: ParentSummary;
  date: string;
  lastInboundAt: string | null;
  routines: {
    id: string;
    type: RoutineType;
    name: string;
    timeOfDay: string;
    target: number | null;
    status: TodayStatus;
    note: string | null;
    respondedAt: string | null;
    latest: string | null;
    lastReportedAt: string | null;
    daysSinceReport: number | null;
    schedule: string;
    nextDue: string | null;
    sentAt: string | null;
    followUpAt: string | null;
    childAlertedAt: string | null;
  }[];
  attention: { kind: string; text: string }[];
  symptoms: { name: string; since: string | null; at: string }[];
  alerts: { id: string; kind: string; createdAt: string }[];
  urgent: { text: string; at: string }[];
  latestReadings: {
    bp: { value: string; at: string } | null;
    sugar: { value: string; at: string } | null;
    weight: { value: string; at: string } | null;
    waterToday: { glasses: number; goal: number | null; at: string } | null;
  };
  appointments: { id: string; title: string; place: string | null; at: string }[];
  pinnedNotes: { id: string; text: string; author: string | null }[];
  /** What they asked for on WhatsApp and nobody has sorted yet. */
  needs: Need[];
}

export type NeedKind = 'MEDICINE' | 'BUY' | 'FIX' | 'BILL' | 'DOCTOR' | 'VISITED' | 'HELP' | 'CALL' | 'VISIT' | 'MISSING';

/** Something the parent asked for in their own words, kept as a to-do for the family. */
export interface Need {
  id: string;
  kind: NeedKind;
  /** The to-do: "Order more Telma 40", "Call Mummy back". */
  title: string;
  /** Their own words, latest mention. */
  quote: string;
  item: string | null;
  medicineId: string | null;
  /** A doctor's visit they mentioned; 00:00 in their timezone when they didn't say a time. */
  at: string | null;
  mentions: number;
  createdAt: string;
  updatedAt: string;
  status?: 'open' | 'done' | 'dismissed';
  doneBy?: string | null;
  doneAt?: string | null;
  toldParentAt?: string | null;
}


export interface ChatMessage {
  id: string;
  direction: 'IN' | 'OUT';
  body: string;
  kind: string;
  buttons: { id: string; title: string }[] | null;
  payload: string | null;
  handledBy: string | null;
  toPhone: string | null;
  voiceClipId: string | null;
  /** Length of the child's clip; null if it has been deleted since. */
  voiceSeconds?: number | null;
  /** The parent sent a voice note. */
  voiceNote?: { id: string; seconds: number } | null;
  /** WhatsApp's receipt: sent | delivered | read | failed. */
  deliveryStatus?: string | null;
  /** What the assistant took from the parent's message and did: ["BP 138/85 saved"]. */
  understood?: string[] | null;
  createdAt: string;
}

export interface ParentVoiceNote {
  id: string;
  seconds: number;
  createdAt: string;
  listenedAt: string | null;
  repliedAt: string | null;
  /** The reminder that was open when it arrived. */
  after: string | null;
}

/** The family's voice that went to the parent, or is waiting for them to tap Listen. */
export interface SentVoice {
  id: string;
  /** null when the recording was deleted since. */
  clipId: string | null;
  label: string;
  seconds: number;
  kind: 'library' | 'reply' | 'hello' | 'wish';
  by: string | null;
  /** The reminder it played with. */
  reminder: string | null;
  status: 'waiting' | 'expired' | 'sent' | 'delivered' | 'read' | 'failed';
  at: string;
}

export interface ParentVoiceNotes {
  /** A voice can be sent: it goes now, or waits for the parent to tap Listen. */
  canSend: boolean;
  /** WhatsApp's 24h window is open, so a voice goes straight away. */
  windowOpen: boolean;
  notes: ParentVoiceNote[];
  sent: SentVoice[];
}

export interface SpecialDay {
  id: string;
  kind: 'BIRTHDAY' | 'ANNIVERSARY' | 'OTHER';
  label: string;
  month: number;
  day: number;
  wish: string | null;
  /** The wish in the child's voice. */
  voiceClipId: string | null;
  voiceSeconds: number | null;
  date: string;
  inDays: number;
}

export interface FamilyMember extends ParentSummary {
  lastInboundAt: string | null;
  today: { done: number; total: number; routines: { type: RoutineType; name: string; status: TodayStatus; latest: string | null; childAlertedAt: string | null }[] };
  attention: number;
  /** Things they asked for that are still open. */
  needs?: number;
  alerts: number;
  urgent: { text: string; at: string }[];
}

export type DayStatus = 'done' | 'not_done' | 'no_response' | 'waiting' | 'upcoming' | 'none';

export interface Trends {
  range: { from: string; to: string; days: number };
  dates: string[];
  bp: { at: string; date: string; systolic: number; diastolic: number; source: string }[];
  sugar: { at: string; date: string; value: number; context: string | null; source: string }[];
  weight: { at: string; date: string; value: number; source: string }[];
  water: { date: string; glasses: number | null }[];
  waterTarget: number | null;
  wellbeing: { date: string; level: 'good' | 'okay' | 'low' | null }[];
  adherence: { id: string; name: string; type: RoutineType; days: { date: string; status: DayStatus; note: string | null }[] }[];
  symptoms: { name: string; count: number; days: string[] }[];
  stats: {
    medicine: { done: number; closed: number } | null;
    medicinePrev: { done: number; closed: number } | null;
    streak: number;
    bpReadings: number;
    waterAvg: number | null;
    waterDays: number;
    daysHeardFrom: number;
  };
}


export interface HealthRecord {
  id: string;
  type: 'MEDICINE' | 'BP' | 'SUGAR' | 'WATER' | 'WEIGHT' | 'WALK' | 'WELLBEING' | 'SYMPTOM';
  valueNum: number | null;
  valueNum2: number | null;
  valueText: string | null;
  unit: string | null;
  context: string | null;
  occurredAt: string;
  source: 'BUTTON' | 'RULES' | 'LLM' | 'DASHBOARD';
  message: { body: string } | null;
  occurrence: { routine: { name: string } } | null;
}

export interface ParentProfile {
  id: string;
  name: string;
  relationship: string;
  phone: string;
  timezone: string;
  emergencyNumber: string;
  language: Language;
  signAs: string | null;
  isOwner: boolean;
  ownerName: string;
  consentStatus: ConsentStatus;
  consentAt: string | null;
  createdAt: string;
}

export interface AskAnswer {
  answer: string;
  facts: string[];
  usedModel: boolean;
}

export interface WeeklyReport {
  parent: { id: string; name: string; relationship: string };
  child: string;
  week: { start: string; end: string; isCurrent: boolean; days: string[]; comparedTo: string };
  summary: string;
  glance: {
    medicine: { done: number; asked: number; notYet: number; noReply: number; change: string | null };
    bp: { count: number; change: string | null };
    water: { avg: number | null; goal: number | null; days: number; change: string | null };
    walk: { done: number; asked: number; notYet: number; noReply: number; change: string | null };
  };
  reminders: { id: string; name: string; type: RoutineType; time: string; done: number; asked: number; notYet: number; noReply: number }[];
  readings: {
    bp: { list: { at: string; date: string; value: number; value2: number | null; source: string }[]; systolic: { min: number; max: number } | null; diastolic: { min: number; max: number } | null };
    sugar: { list: { at: string; date: string; value: number; context: string | null }[]; range: { min: number; max: number } | null };
    weight: { list: { at: string; date: string; value: number }[] };
  };
  water: { byDay: { date: string; glasses: number | null }[]; avg: number | null; goal: number | null };
  feelings: { date: string; level: 'good' | 'okay' | 'low' | null }[];
  symptoms: { name: string; count: number; days: string[]; since: string | null }[];
  changes: string[];
  missing: string[];
  contact: { daysHeardFrom: number; helpAlerts: number; notDoneAlerts: number };
}

export type Language = 'HINGLISH' | 'HINDI' | 'ENGLISH';
export const LANGUAGE_LABEL: Record<Language, string> = { HINGLISH: 'Hinglish', HINDI: 'हिंदी (Hindi)', ENGLISH: 'English' };

export interface Medicine {
  id: string;
  name: string;
  dose: string | null;
  instructions: string | null;
  prescribedBy: string | null;
  pillsLeft: number | null;
  pillsPerDose: number;
  refillAlertDays: number;
  refilledAt: string | null;
  active: boolean;
  daysLeft: number | null;
  routines: Routine[];
}

export interface Appointment {
  id: string;
  title: string;
  place: string | null;
  at: string;
  notes: string | null;
  remindParent: boolean;
  status: 'UPCOMING' | 'DONE' | 'CANCELLED';
}

export interface CareNote {
  id: string;
  text: string;
  pinned: boolean;
  createdAt: string;
  author: { id: string; name: string } | null;
}

export interface Team {
  isOwner: boolean;
  me: string;
  owner: { id: string; name: string; email: string };
  members: { id: string; name: string; email: string; since: string }[];
  invites: { id: string; email: string; createdAt: string; expiresAt: string; link: string }[];
}

export interface DoctorReport {
  parent: { name: string; relationship: string };
  preparedBy: string[];
  generatedAt: string;
  range: { from: string; to: string; days: number };
  medicines: { name: string; dose: string | null; instructions: string | null; prescribedBy: string | null; reminders: string[]; taken: { done: number; notYet: number; noReply: number } }[];
  readings: {
    bp: { at: string; value: string; context: string | null }[];
    bpStats: { systolic: Stats | null; diastolic: Stats | null } | null;
    sugar: { at: string; value: number; context: string | null }[];
    sugarStats: Stats | null;
    weight: { at: string; value: number }[];
  };
  symptoms: { at: string; name: string | null; since: string | null; words: string | null }[];
  wellbeing: { good: number; okay: number; low: number };
  appointments: { at: string; title: string; place: string | null; status: string; notes: string | null }[];
  notes: { text: string; pinned: boolean; at: string; author: string | null }[];
}
export interface Stats { min: number; max: number; avg: number }
