// types/training.ts
import type { EmploymentHistory } from '@/lib/experience/employment-history'

export type ModuleStatus = 'draft' | 'published' | 'archived'
export type LessonType = 'video' | 'audio' | 'guide' | 'acknowledgement'
export type ShowAnswersPolicy = 'after_pass' | 'always' | 'never'
export type RefresherScope = 'full' | 'exam_only'

export interface TrainingCurriculum {
  id: string; key: string; name: string; description: string | null
  applies_to: string; is_default: boolean; show_to_all: boolean; active: boolean
  created_at: string; updated_at: string
}

export interface TrainingModule {
  id: string; curriculum_id: string; title: string; description: string | null
  position: number; is_required: boolean; status: ModuleStatus
  refresher_interval_value: number | null
  refresher_interval_unit: 'months' | 'days' | null
  refresher_scope: RefresherScope
  content_language: string
  notebooklm_url: string | null; version: number
  created_at: string; created_by: string | null; updated_at: string
}

export interface TrainingLesson {
  id: string; module_id: string; position: number; type: LessonType
  is_primary_modality: boolean; title: string
  video_url: string | null; audio_path: string | null; guide_markdown: string | null
  ack_text: string | null; ack_requires_signature: boolean
  est_minutes: number | null; language: string
  created_at: string; updated_at: string
}

export interface TrainingExam {
  id: string; module_id: string; pass_pct: number; draw_count: number
  attempts_before_alert: number; time_limit_seconds: number | null
  show_answers_policy: ShowAnswersPolicy; version: number
  created_at: string; updated_at: string
}

export interface TrainingExamQuestionOption { key: string; text: string }

export interface TrainingExamQuestion {
  id: string; exam_id: string; position: number; stem: string
  options: TrainingExamQuestionOption[]; correct_key: string
  explanation: string | null; hint: string | null; language: string; active: boolean
  created_at: string; updated_at: string
}

/** A module joined with its lessons + exam (+ question count) for the editor/list. */
export interface ModuleWithDetail extends TrainingModule {
  lessons: TrainingLesson[]
  exam: TrainingExam | null
  questionCount: number
}

// ── Plan 2: guard portal ─────────────────────────────────────
export type EnrollmentStatus = 'in_progress' | 'complete'
export type LessonProgressStatus = 'in_progress' | 'completed'

export interface TrainingEnrollment {
  id: string; employee_id: string; curriculum_id: string
  status: EnrollmentStatus; assigned_at: string; completed_at: string | null; updated_at: string
}

export interface TrainingLessonProgress {
  id: string; employee_id: string; lesson_id: string
  status: LessonProgressStatus; progress_pct: number
  last_activity_at: string; completed_at: string | null; updated_at: string
}

export interface TrainingAcknowledgement {
  id: string; employee_id: string; lesson_id: string
  content_version: number; signature_text: string | null; ack_at: string
}

export type RecertSource = 'initial' | 'retake' | 'recert'

/** One completion CYCLE of a (guard, module). Current = superseded_at null. */
export interface TrainingModuleCompletion {
  id: string; employee_id: string; module_id: string; curriculum_id: string
  cycle: number; source: RecertSource; refresher_scope: RefresherScope
  content_version: number | null
  started_at: string; completed_at: string | null; superseded_at: string | null; created_at: string
}

/** A module's certification history row for the guard's My Records view. */
export interface GuardCertificationRow {
  moduleId: string; moduleTitle: string
  /** Cycle number (≥ 1). */
  cycle: number; source: RecertSource
  completedAt: string | null; dueAt: string | null; recertState: RecertState
  /** True when this cycle has been superseded by a newer recert — there is no
   *  current certificate to download for it (the cert route serves only the
   *  current cycle). Set by the guard My-Records reader; the admin reader filters
   *  superseded rows out so it leaves this undefined. */
  superseded?: boolean
}

// ── Phase 7: certificates ────────────────────────────────────
export type CertificateKind = 'module' | 'curriculum'

/** Presentational validity badge derived from the cert's valid-until + now. */
export interface CertificateValidity {
  /** Underlying recert state ('none' = non-recurring / no expiry). */
  state: RecertState
  /** 'Valid' | 'Expiring soon' | 'Expired' | 'Valid · no expiry'. */
  label: string
  tone: 'emerald' | 'amber' | 'red'
}

/** Everything the certificate PDF needs — a plain, serializable bundle. */
export interface CertificateData {
  kind: CertificateKind
  serial: string
  recipient: {
    fullName: string
    guardCode: string | null
    position: string | null
    detachmentName: string | null
  }
  /** Module title, or curriculum name. */
  subjectTitle: string
  /** Module version; null for a curriculum certificate. */
  subjectVersion: number | null
  validFrom: string            // ISO timestamp (completion / enrollment completed_at)
  validUntil: string | null    // ISO timestamp, or null = no scheduled re-certification
  validity: CertificateValidity
  generatedAt: string          // ISO, stamped at load time
}

/** A module's table-of-contents: its lessons (+ exam) as navigable steps. */
export type TocStepType = LessonType | 'exam'
export type TocStepState = 'done' | 'current' | 'available' | 'locked'

export interface TocStep {
  /** lesson id, or the literal 'exam' */
  key: string
  title: string
  type: TocStepType
  href: string
  state: TocStepState
}

export interface ModuleToc {
  moduleId: string
  moduleTitle: string
  steps: TocStep[]
}

/** Per-module progress state shown on the portal Home + records. */
export type ModuleProgressState = 'not_started' | 'in_progress' | 'ready_for_exam' | 'complete'

/** Re-certification status derived from a module's next-due date. */
export type RecertState = 'none' | 'up_to_date' | 'due_soon' | 'overdue'

export interface ModuleProgress {
  moduleId: string
  state: ModuleProgressState
  stepsDone: number
  stepsTotal: number
}

/** The guard header shown atop the portal. */
export interface GuardPortalIdentity {
  employeeId: string
  fullName: string
  guardCode: string | null
  position: string | null
  status: string
  detachmentName: string | null
  startDate: string | null      // employees.start_date (date-only)
  supervisorName: string | null
}

/** A module joined with its lessons + exam-meta + the guard's per-step state. */
export interface GuardModuleView extends TrainingModule {
  lessons: TrainingLesson[]
  hasExam: boolean
  examPassPct: number | null
  /** the module's exam id, when it has one (for the "Take exam" link) */
  examId: string | null
  progress: ModuleProgress
  /** the lesson to resume on (first incomplete), or null when the module is done */
  resumeLessonId: string | null
  /** current cycle's completed date (ISO), or null if not currently complete */
  completedAt: string | null
  /** current cycle number (0 when no completion row yet) */
  cycle: number
  /** next refresher due date (ISO), or null when the module has no interval */
  dueAt: string | null
  /** refresher status derived from dueAt + now */
  recertState: RecertState
  /** origin of the effective cadence: 'module' = module default, 'client' or 'detachment' = overridden */
  cadenceSource?: 'module' | 'client' | 'detachment'
}

export interface GuardCurriculumBlock {
  curriculumId: string
  name: string
  description: string | null
  overallPct: number
  requiredComplete: boolean
  modules: GuardModuleView[]
}

export interface GuardPortalHome {
  identity: GuardPortalIdentity
  /** All EW employments (one per guard code); drives the card's history block. */
  employmentHistory: EmploymentHistory
  curricula: GuardCurriculumBlock[]   // stacked sections; default first
  overallPct: number                  // aggregate across rendered curricula (weighted by required step counts)
  requiredComplete: boolean           // AND across rendered curricula
  /** first incomplete required step across curricula (default first) */
  continueLessonId: string | null
  /** first required module that has all lessons done but its exam unpassed (for Continue) */
  continueExamModuleId: string | null
  /** true when an admin is viewing another guard's portal read-only (?as=…). */
  preview: boolean
  /** true when the signed-in viewer is an admin. Gates the certificate download —
   *  guards see completion status only (the PDF route enforces the same rule). */
  isAdmin: boolean
}

/** A single lesson rendered in the player. */
export interface GuardLessonView {
  lesson: TrainingLesson
  moduleId: string
  moduleTitle: string
  moduleVersion: number
  completed: boolean
  acknowledged: boolean
  /** Where to go after completing/signing THIS lesson: the next incomplete lesson
   *  in the module, else the module exam if now unlocked, else the training home. */
  nextHref: string
  /** the module's lessons (+ exam) for the in-page table of contents */
  toc: ModuleToc
  /** true when an admin is previewing this lesson read-only (?as=…). */
  preview: boolean
}

export interface GuardRecordRow {
  kind: 'lesson' | 'acknowledgement' | 'exam'
  lessonId: string
  lessonTitle: string
  moduleTitle: string
  at: string                 // completed_at / ack_at / submitted_at (ISO timestamp)
  signatureText?: string | null
  scorePct?: number | null         // exam rows
  passed?: boolean | null          // exam rows
}

// ── Plan 3: exams ────────────────────────────────────────────
export interface TrainingExamAttempt {
  id: string; employee_id: string; exam_id: string; exam_version: number
  drawn_question_ids: string[]
  answers: Record<string, string>
  score_pct: number | null; passed: boolean | null
  started_at: string; submitted_at: string | null; time_taken_seconds: number | null
  kiosk_session_id: string | null; supervised_by: string | null; created_at: string
}

/** A question as DRAWN for the guard — options shuffled, NO correct_key.
 *  `hint` is advisory guidance shown on demand; it never reveals the answer. */
export interface ExamDrawQuestion {
  id: string
  stem: string
  language: string
  options: { key: string; text: string }[]
  hint?: string | null
}

/** Return of the draw RPC (via startExamAttempt). */
export interface ExamDrawResult {
  attemptId: string
  timeLimitSeconds: number | null
  questions: ExamDrawQuestion[]
}

/** Return of submitExamAttempt — the score only, never the answer key. */
export interface ExamSubmitResult {
  scorePct: number
  passed: boolean
  total: number
  correct: number
  attemptNumber: number
  showAnswersPolicy: ShowAnswersPolicy
}

/** One reviewed question (only returned when the policy gate allows). */
export interface ExamReviewItem {
  id: string
  stem: string
  options: { key: string; text: string }[]
  correctKey: string
  chosenKey: string | null
  isCorrect: boolean
  explanation: string | null
}

export type ExamReviewResult =
  | { allowed: true; scorePct: number; passed: boolean; items: ExamReviewItem[] }
  | { allowed: false; reason: 'not_passed' | 'never' }

/** A prior attempt summarised for the intro page's history list. */
export interface ExamAttemptSummary {
  id: string
  scorePct: number | null
  passed: boolean | null
  submittedAt: string | null
}

/** Everything the exam intro page needs. */
export interface ExamIntro {
  moduleId: string
  moduleTitle: string
  examId: string
  passPct: number
  drawCount: number
  questionBankSize: number
  timeLimitSeconds: number | null
  attemptsBeforeAlert: number
  showAnswersPolicy: ShowAnswersPolicy
  lessonsComplete: boolean        // all lessons + required acks done → exam unlocked
  bestScorePct: number | null
  passed: boolean
  attempts: ExamAttemptSummary[]
  /** the module's lessons (+ exam) for the in-page table of contents */
  toc: ModuleToc
  preview: boolean                // admin ?as= read-only
}
