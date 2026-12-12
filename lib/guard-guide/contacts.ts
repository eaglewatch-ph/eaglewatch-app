/**
 * The company contact directory, kept apart from guard-guide.ts so the client
 * bundle (template-engine.ts, TemplateCard.tsx) can use it without pulling in
 * the supervisor-only sections of the guide.
 *
 * The directory mobiles in this file are placeholders (the 0900 000 block). The real numbers come from the Vercel env
 * var NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES (Production + Preview): a JSON map of contact id -> phones, read by
 * directory-phones.ts. A contact missing from the map shows its placeholder, and a production build fails if the map
 * is missing or incomplete (next.config.ts). To change a number, edit the env var and redeploy.
 *
 * The same goes for the people's names: placeholders here, the real ones from NEXT_PUBLIC_GUARD_GUIDE_NAMES (a JSON map of
 * contact id -> name, read by directory-names.ts, same production check). The ids are kept as they are: they key the phone map.
 */

import { directoryName } from './directory-names';
import { directoryPhones } from './directory-phones';

export interface Phone {
  /** As shown to guards, e.g. "0900 000 0001" */
  display: string;
  /** For tel:/sms: links, e.g. "+639000000001". A short code ("911") is the dial string as is: it gives `tel:911`. */
  e164: string;
  /** A short emergency code (911, 143): it can be called but not texted, so no Text button. */
  shortCode?: true;
  network?: "Globe" | "Smart";
}

export interface Contact {
  id: string;
  name: string;
  role: string;
  /** What to contact them about */
  handles?: string;
  group: "emergency" | "department" | "head" | "senior";
  phones: readonly Phone[];
  /** Set while a number or label is unconfirmed */
  needsConfirmation?: string;
}

export const CONTACTS = [
  // Emergency numbers (shown first in the Contacts topic and in Emergencies on Post)
  {
    id: "emergency-911",
    name: "Emergency",
    role: "Emergency number",
    handles: "Police, fire, ambulance, nationwide",
    group: "emergency",
    phones: [{ display: "911", e164: "911", shortCode: true }],
  },
  {
    id: "red-cross-143",
    name: "Philippine Red Cross",
    role: "Emergency number",
    group: "emergency",
    phones: [{ display: "143", e164: "143", shortCode: true }],
  },
  // Departments (escalation step 3)
  {
    id: "post-deployment",
    name: "Post Deployment",
    role: "Department",
    handles: "Old guards: sound-off on arrival, leave texts, transfers, Back to Duty and reliever requests, day-off and VL questions",
    group: "department",
    phones: directoryPhones("post-deployment", [{ display: "0900 000 0001", e164: "+639000000001" }]),
  },
  {
    id: "deployment",
    name: "Deployment",
    role: "Department",
    handles: "New guards",
    group: "department",
    phones: directoryPhones("deployment", [{ display: "0900 000 0002", e164: "+639000000002" }]),
  },
  {
    id: "pre-deployment",
    name: "Pre-Deployment",
    role: "Department",
    handles: "201 file concerns, NBI / Police / Barangay clearances, and requirements before your first post",
    group: "department",
    phones: directoryPhones("pre-deployment", [{ display: "0900 000 0003", e164: "+639000000003" }]),
  },
  {
    id: "discipline",
    name: "Discipline",
    role: "Department",
    handles: "Incident reports, violations, memos and hearings",
    group: "department",
    phones: directoryPhones("discipline", [{ display: "0900 000 0004", e164: "+639000000004" }]),
  },
  {
    id: "payroll",
    name: "Payroll",
    role: "Department",
    handles: "Salary concerns",
    group: "department",
    phones: directoryPhones("payroll", [{ display: "0900 000 0005", e164: "+639000000005" }]),
  },
  {
    id: "benefits",
    name: "Benefits",
    role: "Department",
    handles: "ATM, cash advance, SSS, PhilHealth, Pag-IBIG",
    group: "department",
    phones: directoryPhones("benefits", [{ display: "0900 000 0006", e164: "+639000000006" }]),
  },
  {
    id: "payables",
    name: "Payables / Receivables",
    role: "Department",
    handles: "Deductions, receivables",
    group: "department",
    phones: directoryPhones("payables", [{ display: "0900 000 0007", e164: "+639000000007" }]),
  },
  {
    id: "materials",
    name: "Materials",
    role: "Department",
    handles: "Uniform, paraphernalia",
    group: "department",
    phones: directoryPhones("materials", [{ display: "0900 000 0008", e164: "+639000000008" }]),
  },
  {
    id: "medical",
    name: "Medical",
    role: "Department",
    handles: "Medical exams, fit-to-work, sick leave proof",
    group: "department",
    phones: directoryPhones("medical", [{ display: "0900 000 0009", e164: "+639000000009" }]),
  },
  {
    id: "recruitment",
    name: "Recruitment",
    role: "Department",
    handles: "Applicants, referral commission",
    group: "department",
    phones: directoryPhones("recruitment", [
      { display: "0900 000 0010", e164: "+639000000010", network: "Globe" },
      { display: "0900 000 0011", e164: "+639000000011", network: "Smart" },
    ]),
  },
  {
    id: "manhour-receiving",
    name: "Manhour: Receiving",
    role: "Department",
    handles: "Submitting your DMC (daily manhour card)",
    group: "department",
    phones: directoryPhones("manhour-receiving", [{ display: "0900 000 0012", e164: "+639000000012" }]),
  },
  {
    id: "manhour-dmc-auditor",
    name: "Manhour: DMC Auditor",
    role: "Department",
    handles: "Questions about hours counted on your DMC",
    group: "department",
    phones: directoryPhones("manhour-dmc-auditor", [{ display: "0900 000 0013", e164: "+639000000013" }]),
  },
  {
    id: "manhour-biometrics",
    name: "Manhour: Biometrics",
    role: "Department",
    handles: "Biometrics time in / time out",
    group: "department",
    phones: directoryPhones("manhour-biometrics", [{ display: "0900 000 0014", e164: "+639000000014" }]),
  },

  {
    id: "training-officer",
    name: "Training Officer",
    role: "Department",
    handles: "Security licence renewal and LESP documents",
    group: "department",
    phones: directoryPhones("training-officer", [{ display: "0900 000 0015", e164: "+639000000015" }]),
  },

  // Department Heads (escalation step 4)
  {
    id: "head-1",
    name: directoryName("head-1", "Ramon Dizon"),
    role: "Deployment / Operations (Deployment Manager)",
    group: "head",
    phones: directoryPhones("head-1", [{ display: "0900 000 0016", e164: "+639000000016" }]),
  },
  {
    id: "head-2",
    name: directoryName("head-2", "Teresita Bagtas"),
    role: "HR",
    group: "head",
    phones: directoryPhones("head-2", [{ display: "0900 000 0017", e164: "+639000000017" }]),
  },
  {
    id: "head-3",
    name: directoryName("head-3", "Marites Lacson"),
    role: "Accounting",
    group: "head",
    phones: directoryPhones("head-3", [{ display: "0900 000 0018", e164: "+639000000018" }]),
  },
  {
    id: "head-4",
    name: directoryName("head-4", "Eduardo Villamor"),
    role: "Senior Operations",
    group: "head",
    phones: directoryPhones("head-4", [{ display: "0900 000 0019", e164: "+639000000019" }]),
  },
  {
    id: "head-5",
    name: directoryName("head-5", "Lorenzo Pascual"),
    role: "Discipline Manager",
    group: "head",
    phones: directoryPhones("head-5", [{ display: "0900 000 0020", e164: "+639000000020" }]),
  },

  // Senior Management (escalation step 5)
  {
    id: "senior-1",
    name: directoryName("senior-1", "Remedios Aguinaldo"),
    role: "Comptroller",
    group: "senior",
    phones: directoryPhones("senior-1", [{ display: "0900 000 0021", e164: "+639000000021" }]),
  },
  {
    id: "senior-2",
    name: directoryName("senior-2", "Fernando Cabrera"),
    role: "President",
    group: "senior",
    phones: directoryPhones("senior-2", [{ display: "0900 000 0022", e164: "+639000000022" }]),
  },
] as const satisfies readonly Contact[];

export type ContactId = (typeof CONTACTS)[number]["id"];

/** The first word of a person contact's name, e.g. for "Sir <first name>" in the guide text. */
export function contactFirstName(id: ContactId): string {
  const c = CONTACTS.find((x) => x.id === id);
  return (c ? c.name : id).split(" ")[0];
}

/**
 * A directory entry by id. `directory` is the saved copy's own entries (the reader shows the numbers it was saved with);
 * without it the bundled CONTACTS are used (the online pages).
 */
export function getContact(id: ContactId, directory?: readonly Contact[]): Contact {
  const c = (directory ?? CONTACTS).find((x) => x.id === id);
  if (!c) throw new Error(`Unknown contact: ${id}`);
  return c;
}

export function telHref(phone: Phone): string {
  return `tel:${phone.e164}`;
}

/** Ids of the person contacts: the ones whose names come from the env (departments and emergency numbers keep their own). */
export const PERSON_CONTACT_IDS: readonly ContactId[] = CONTACTS.filter((c) => c.group === "head" || c.group === "senior").map((c) => c.id);
