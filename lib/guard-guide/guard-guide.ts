/**
 * EagleWatch Guard Guide: in-app content
 *
 * Source:      "EagleWatch Deployment Critical Reminders (Revised Nov 2026)"
 * Supersedes:  "Eaglewatch Deployment Critical Reminders (As of Feb 12, 2026)"
 *
 * Pure data + types, no UI. Suggested rendering:
 *   - Guide home: one card per section (icon, title, summary), in array order.
 *   - Section screen: render `blocks` top to bottom.
 *   - `template` blocks: render with <TemplateCard /> (TemplateCard.tsx).
 *     Guards can copy the blank template, or fill it in (name, detachment,
 *     date and time pre-filled) and copy or text the finished message.
 *   - Supervisor sections: show only to users with a supervisor/SIC role
 *     (use getSections(role)).
 *
 * Template syntax is documented in template-engine.ts.
 * Search "TODO(confirm)" for anything still open.
 *
 * Server-only: it holds the supervisor-only sections, so it must never reach a client bundle
 * (client files import only types from it; lib/guard-guide/__tests__/imports.test.ts enforces that).
 */

import "server-only";
import type { AppLinkAudience } from "./app-links";
import { CONTACTS, contactFirstName, getContact, telHref, type Contact, type ContactId, type Phone } from "./contacts";
import { BEYOND_12_NEW_PATH } from "@/lib/beyond-12/paths";
import { BEYOND_12_TEMPLATE_BODY, BEYOND_12_TEMPLATE_EXAMPLE } from "@/lib/beyond-12/template";

// The directory lives in contacts.ts (so the client bundle can use it without
// the supervisor-only sections); re-exported so this module's API is unchanged.
export { CONTACTS, getContact, telHref };
export type { Contact, ContactId, Phone };

// The version lives in version.ts (client-safe); re-exported so this module's API is unchanged.
export { GUIDE_VERSION } from "./version";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Audience = "guard" | "supervisor";
export type Tone = "info" | "warning" | "danger";

/** Resolved at runtime from the guard's current detachment assignment. */
export type DynamicRecipient = "supervisor" | "sic";

export interface Rule {
  text: string;
  /** Penalty or consequence, shown as a warning tag */
  consequence?: string;
  example?: string;
}

export interface Template {
  id: string;
  title: string;
  /** Who to text. Shown as "Send to" chips. */
  sendTo: readonly Recipient[];
  /**
   * The text format exactly as guards should send it. Fill-in fields are
   * found automatically (see template-engine.ts):
   *   "Label:" at line end   -> field     "Label –" at line end -> field
   *   "[Hint]" anywhere      -> field     "[Label: A|B]"        -> choice
   */
  body: string;
  example?: string;
}

export type Block =
  | { type: "text"; text: string }
  | { type: "callout"; tone: Tone; title?: string; text: string }
  | { type: "rules"; title?: string; numbered?: boolean; items: readonly Rule[] }
  | { type: "steps"; title?: string; items: readonly { title: string; text?: string }[] }
  | { type: "checklist"; title?: string; items: readonly string[] }
  | { type: "table"; title?: string; columns: readonly string[]; rows: readonly (readonly string[])[] }
  | { type: "template"; template: Template }
  | { type: "contacts"; title?: string; ids: readonly ContactId[] }
  | { type: "link"; label: string; href: string }
  /** Internal "do it in the app" button. Shown only to viewers who can open `href` (see app-links.ts). */
  | { type: "appLink"; label: string; href: string; for: AppLinkAudience; note?: string }
  /** Link to another topic of the guide (same tab). Renders nothing for a viewer who cannot open that topic. */
  | { type: "topicLink"; sectionId: SectionId; label: string }
  | { type: "quote"; text: string; lang: "en" | "fil" };

export interface Section {
  id: string;
  audience: Audience;
  title: string;
  /** lucide-react icon name */
  icon: string;
  /** One line under the title on the guide home screen */
  summary: string;
  blocks: readonly Block[];
}

export type Recipient = DynamicRecipient | ContactId;

/**
 * Every section id, listed out (not derived from SECTIONS: a topicLink block names one, and deriving it would make the
 * type refer to itself). SectionIdsAreComplete, below SECTIONS, fails to compile if this list and the sections drift apart.
 */
export type SectionId =
  | "start-of-shift"
  | "on-post"
  | "end-of-shift"
  | "emergencies"
  | "report-incident"
  | "offenses-penalties"
  | "absent-awol"
  | "back-to-duty"
  | "day-off"
  | "vacation-leave"
  | "uniform-documents"
  | "pay-benefits"
  | "concerns"
  | "contacts"
  | "sup-guard-cant-report"
  | "sup-back-to-duty"
  | "sup-guard-mounting"
  | "sup-visitation"
  | "sup-beyond-12"
  | "sup-vl"
  | "sup-day-off"
  | "sup-relay-concern"
  | "sup-licences";

// ---------------------------------------------------------------------------
// Shared content
// ---------------------------------------------------------------------------

const AWOL_BARRIERS: readonly Rule[] = [
  {
    text: "Text the 5 W's (What, Who, Where, When, Why) to Post Deployment and your Supervisor at least 2 hours before duty.",
    example: "Shift at 0700H → texted Supervisor at 0447H.",
  },
  {
    text: "Call your Supervisor right away to validate your leave.",
    example: "Called Supervisor at 0500H.",
  },
  {
    text: "Send a leave status update every 3rd day of your leave (day 3, 6, 9 and so on) to your Supervisor, for both sick and emergency leave.",
    example: "Leave starts Nov 1: send updates on Nov 3, 6 and 9.",
  },
  {
    text: "Show adequate and acceptable proof when you return.",
    example: "Doctor's prescription, hospital or medicine receipts, lab results, or documents proving the emergency.",
  },
];

// The Code of Discipline 2024 (46 offenses, categories A-H). One schedule for every client and detachment.
const LADDER = "5, 10, 15 days' suspension, then dismissal";
const DISMISSAL = "Dismissal on the 1st offense";

/** One category of the full list: a table titled "<letter>. <name>" of [offense, what it means, penalty] rows. */
interface OffenseCategory {
  title: string;
  rows: readonly (readonly [string, string, string])[];
}

const OFFENSE_CATEGORIES: readonly OffenseCategory[] = [
  {
    title: "A. Offenses Against Work Ethics",
    rows: [
      ["A1 AWOL", "Absent without notice, a text or call less than 2 hours before duty or none at all, no leave update, or incomplete or invalid proof.", LADDER],
      ["A2 Late to guard mounting 3 times in 30 days", "Late to or missing the daily guard mounting 3 times within 30 days.", LADDER],
      ["A3 Unauthorized extension of leave", "Extending a leave without authorization.", LADDER],
      ["A4 Unauthorized straight duty", "Working straight duty without your superior officer's approval.", "5, 10, 15 days' suspension with no pay, then dismissal with no pay"],
      ["A5 Failure to salute", "Not saluting your superior officer or company officials on duty.", "\"I Will\" 100 times, then 200, then 300, then 5 days' suspension"],
      ["A6 Absence or tardiness from training", "Absent or late for company orientations and related trainings.", LADDER],
      ["A7 Laxity (sitting on duty)", "Sitting for a long time when your duty requires standing or moving.", LADDER],
      ["A8 Giving false information", "Giving false information, or asking the client to take your side.", LADDER],
      ["A9 Insubordination", "Refusing a lawful order, or refusing to acknowledge a memo or order from the client or the company.", LADDER],
      ["A10 Fomenting intrigue", "Spreading false information or rumors, or stirring up trouble.", LADDER],
      ["A11 Negligence of duty", "Doing nothing, or doing something that is not part of your duty.", LADDER],
      ["A12 Temporary abandonment of post", "Leaving your post for 1–15 minutes without notice. Long breaks without permission count too.", LADDER],
      ["A13 Sleeping on duty (sitting)", "Sleeping while sitting.", LADDER],
      ["A14 Sleeping on duty (lying down)", "Sleeping while lying down.", DISMISSAL],
      ["A15 Permanent abandonment of post", "Leaving your post for 16 minutes or more without notice.", DISMISSAL],
      ["A16 Duty with an expired license", "Working with an invalid or expired license, or using your own unlicensed firearm.", DISMISSAL],
      ["A17 Disobedience to a lawful order", "Refusing overtime despite ample notice, refusing a post assignment, refusing to explain in an investigation, or not following lawful procedures (for example, no sound-off text, or a late, incomplete or missing 5-minute incident report).", LADDER],
    ],
  },
  {
    title: "B. Offenses Against Persons and Property",
    rows: [
      ["B1 Unauthorized use of equipment", "Using machines, tools or equipment without authority.", LADDER],
      ["B2 Radio handling violation", "Breaking the radio handling procedures.", LADDER],
      ["B3 Negligence causing damage", "Careless use of client or company tools or vehicles, or rough play, that causes loss, damage or injury.", "Pay back the lost or damaged item, plus 5, 10, 15 days' suspension, then dismissal"],
      ["B4 Conduct unbecoming", "Quarreling with a supervisor or co-guard, raised voices, malicious or rude remarks, arrogance, rough play, or scandal on duty.", LADDER],
      ["B5 Malicious mischief or vandalism", "Vandalism, deliberately destroying property, or threatening to damage it.", DISMISSAL],
      ["B6 Instigating a quarrel", "Provoking or fighting, trying to hurt someone, threats, or vulgar or obscene language.", DISMISSAL],
      ["B7 Theft or pilferage", "Stealing, or taking, eating or giving away any client product or food (leftovers too) without authorization, or not logging lost and found items.", DISMISSAL],
      ["B8 Unauthorized driving of vehicles", "Using client or company vehicles or property for private use.", DISMISSAL],
      ["B9 Unauthorized entry", "Letting unauthorized persons use company vehicles, or staying in or letting non-employees into restricted areas, especially at night.", DISMISSAL],
      ["B10 Deadly weapons", "Having firearms, bladed weapons, explosives or flammable materials on company premises without authority.", DISMISSAL],
      ["B11 Violation of gun safety rules", "Firing carelessly, accidental or illegal discharge, losing a firearm, or having a firearm outside the authorized area.", DISMISSAL],
    ],
  },
  {
    title: "C. Offenses Against Agency / Client Interest & Integrity",
    rows: [
      ["C1 Violating the NDA", "Giving confidential information to unauthorized persons.", DISMISSAL],
      ["C2 Accepting tips or bribes", "Offering or accepting cash or valuable gifts using the client's or company's name, or abusing authority.", DISMISSAL],
      ["C3 Treason", "Getting others to break company or client rules.", DISMISSAL],
    ],
  },
  {
    title: "D. Acts of Dishonesty / Integrity",
    rows: [
      ["D1 Dishonesty", "Falsifying time cards, logbooks, schedules or reports, false testimony, misleading a superior, or misreporting or pocketing cash.", DISMISSAL],
      ["D2 Attempted payroll padding", "Tampering with the biometrics machine or its data, or having more than one fingerprint on it without authorization.", DISMISSAL],
    ],
  },
  {
    title: "E. Offenses Against Public Morals",
    rows: [
      ["E1 Duty under the influence", "Reporting for work drunk or on prohibited drugs, having prohibited drugs, failing a company drug test, or a supervisor failing to spot it.", DISMISSAL],
      ["E2 Gross misconduct", "Indecent acts, obscene language, sexual harassment, an illicit affair, or gambling.", DISMISSAL],
    ],
  },
  {
    title: "F. Offenses Against Security, Health, & Sanitation",
    rows: [
      ["F1 Conduct unbecoming (sanitation)", "Littering, spitting, urinating on walls, or otherwise making the area unsanitary.", LADDER],
      ["F2 Smoking or vaping on duty", "Smoking or vaping while on duty.", DISMISSAL],
      ["F3 Cellphone on duty", "Using a cellphone, playing games or using gadgets that are not related to your work.", DISMISSAL],
    ],
  },
  {
    title: "G. Offenses Concerning Guard Appearance Standard / Logbook Recording",
    rows: [
      ["G1 Substandard uniform", "Unpressed, dirty or incomplete uniform (including an updated DDO), missing buttons, unshaved mustache, untidy or long hair, long dirty fingernails, or biometrics in or out in an incomplete uniform.", "1st offense: Warning & Promissory. Then 5, 10, 15 days' suspension"],
      ["G2 Improper logbook recording", "Early, late or missing periodic entries, no logbook entry for the turnover of post, no physical inventory, or an unusual event not logged.", LADDER],
    ],
  },
  {
    title: "H. Other Offenses and Violations",
    rows: [
      ["H1 Conviction of a crime involving moral turpitude", "Convicted of a crime involving moral turpitude.", DISMISSAL],
      ["H2 Refusal to explain", "Refusing to give an explanation or statement in an investigation. Counted as disobedience to a lawful order (A17).", LADDER],
      ["H3 Loss of trust and confidence", "The company no longer trusts you with your duty.", DISMISSAL],
      ["H4 Assisting or protecting criminals", "Helping or protecting criminals, on duty or off duty.", DISMISSAL],
      ["H5 Criminal conviction", "Convicted of a crime in court.", DISMISSAL],
      ["H6 Moonlighting", "Working a similar duty for another company or agency.", DISMISSAL],
    ],
  },
];

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export const SECTIONS = [
  // ===================== GUARD SECTIONS =====================
  {
    id: "start-of-shift",
    audience: "guard",
    title: "Start of Shift",
    icon: "Clock",
    summary: "Be on time, sound off, and time in and out on biometrics.",
    blocks: [
      {
        type: "table",
        title: "Be on time",
        columns: ["When you arrive", "What it means"],
        rows: [
          ["30 min before shift (0630H / 1830H)", "On time. Guard mounting (formation and inspection) starts."],
          ["Up to shift start (0700H / 1900H)", "Your grace period. Do not count on more."],
          ["1–15 min after shift start (0701H–0715H)", "Late: disobedience to a lawful order."],
          ["16 min or more (0716H / 1916H onward)", "AWOL. The guard on day-off is recalled."],
        ],
      },
      {
        type: "rules",
        title: "Why this matters",
        items: [
          { text: "An unmanned post can lead to client complaints or termination of the contract." },
          { text: "It prevents conflicts between guards over late arrival and unpaid extended duty." },
          { text: "It keeps the outgoing guard's extension short, because a reliever can be recalled right away." },
        ],
      },
      {
        type: "text",
        text: "Female guards write LG (Lady Guard) instead of SG.",
      },
      {
        type: "template",
        template: {
          id: "sound-off",
          title: "Sound-off text (send on arrival)",
          sendTo: ["post-deployment"],
          body: "[Prefix: SG|LG] [Surname] arrived at [Detachment] at [Time]H.",
          example: "SG Dela Cruz arrived at Ateneo Law School at 0630H.",
        },
      },
      {
        type: "appLink",
        for: "guard",
        label: "Sound off in the app",
        href: "/dashboard/reports/guard/soundoff/new",
        note: "Also records your arrival in EagleWatch. Still send the text above.",
      },
      {
        type: "callout",
        tone: "danger",
        title: "No sound-off",
        text: "No sound-off text = disobedience to a lawful order. You can be suspended.",
      },
      {
        type: "rules",
        title: "No In and No Out = No Pay",
        items: [
          { text: "Time in and time out on the biometrics every duty.", consequence: "No pay for that duty" },
          { text: "Biometrics protects everyone's job: it stops false attendance (payroll padding). A major client removed 165 guards of another agency for payroll padding." },
          { text: "No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty." },
        ],
      },
      {
        type: "callout",
        tone: "info",
        title: "Live near your post",
        text: "Your detachment should be 30 minutes or less from home. If your travel is 1 hour or more, request a transfer to a nearer detachment or arrange boarding.",
      },
      {
        type: "quote",
        lang: "fil",
        text: "Kung tayo ay naghihigpit, hindi dahil tayo ay ginigipit. Kung hindi, ayaw lang natin maputol ang inuuwing tinapay sa pamilya.",
      },
    ],
  },

  {
    id: "on-post",
    audience: "guard",
    title: "On Post",
    icon: "Shield",
    summary: "Relief, breaks, cellphone rules and conduct while on duty.",
    blocks: [
      {
        type: "rules",
        items: [
          {
            text: "Never leave your post until your reliever has taken over. If your reliever is not there at shift start, call and text your Supervisor right away, then stay on post. Your Supervisor recalls a guard on day-off and reports your extra hours.",
            consequence: "Leaving before you are relieved = abandonment of post",
          },
          {
            text: "You get 1 hour of break per 12-hour duty (e.g. 30 + 30 minutes). Take it only at your scheduled times and record it in the logbook or form with the stamp pad.",
            consequence: "Leaving post outside your schedule = abandonment of post",
          },
          {
            text: "Where cellphone holders are provided, deposit your phone before duty. Alone on a single post? You may use your phone only to send a required report (sound-off, incident, relief not arrived), then put it away. Is there an officer (your SIC, the Shift-in-Charge, or your Supervisor) at your detachment? Report to them directly instead of using your phone.",
            consequence: "Other cellphone use on duty: you can be dismissed",
          },
          {
            text: "Will your duty run past 12 hours? Tell your SIC or Supervisor at once. They send the extension text to Post Deployment and Manhour within 2 hours from when the extension begins.",
          },
          {
            text: "An illicit affair with a co-guard or any staff in your line of work or detachment is not allowed.",
          },
        ],
      },
      {
        type: "rules",
        title: "Daily duty rules",
        items: [
          {
            text: "Write your logbook in 24-hour time (for example 1830H), with an entry every 20 to 30 minutes.",
            consequence: "Early, late or missing entries: 5, 10, 15 days' suspension, then dismissal",
          },
          { text: "Answer the post telephone within 3 rings." },
          {
            text: "Do not post complaints about EagleWatch, your work or the client on social media.",
            consequence: "You can be dismissed",
          },
          {
            text: "Counterfeit money? Do not give it back to the customer. Keep it in an envelope, call the police on their non-emergency line, then tell your Supervisor.",
          },
        ],
      },
      {
        type: "rules",
        title: "Customer service: never",
        items: [
          { text: "Never judge a person by how they dress." },
          {
            text: "Never say \"I don't know\". Refer the person to the store manager or your Supervisor.",
          },
        ],
      },
    ],
  },

  {
    id: "end-of-shift",
    audience: "guard",
    title: "End of Shift",
    icon: "LogOut",
    summary: "Stay until your relief guard arrives. Then hand over, time out and leave the area.",
    blocks: [
      {
        type: "rules",
        items: [
          {
            text: "Never leave your post until your relief guard has arrived and taken over.",
            consequence: "Leaving before you are relieved = abandonment of post",
          },
        ],
      },
      {
        type: "text",
        text: "Relief not there at shift start? Call and text your Supervisor, then stay on post.",
      },
      { type: "topicLink", sectionId: "on-post", label: "See On Post" },
      {
        type: "steps",
        title: "In your last 30 minutes",
        items: [
          { title: "Write your logbook entry" },
          { title: "Turn over keys, radio and post items to your relief guard" },
          { title: "Brief your relief guard on what happened during your shift" },
          {
            title: "Time out",
            text: "Single post: time out in the EagleWatch app. Detachment: time out on the biometrics.",
          },
          { title: "Leave the area", text: "Do not loiter in the area after your shift." },
        ],
      },
      {
        type: "rules",
        items: [
          { text: "No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty." },
        ],
      },
    ],
  },

  {
    id: "emergencies",
    audience: "guard",
    title: "Emergencies on Post",
    icon: "Flame",
    summary: "Who to call first, and your first 3 steps in a fire, earthquake, hold-up, medical emergency, bomb threat or flood.",
    blocks: [
      {
        type: "callout",
        tone: "danger",
        title: "Who to call",
        text: "Call your Supervisor, then the store manager, then the police. Fire, a hold-up, a bomb threat or someone badly hurt: call 911 first.",
      },
      { type: "contacts", title: "Emergency numbers", ids: ["emergency-911", "red-cross-143"] },
      {
        type: "steps",
        title: "Fire",
        items: [
          { title: "Raise the alarm and get people out by the nearest safe exit." },
          { title: "Call 911, then your Supervisor and the store manager." },
          { title: "Use a fire extinguisher only on a small fire, and only if your way out is clear." },
        ],
      },
      {
        type: "steps",
        title: "Earthquake",
        items: [
          { title: "Drop, cover and hold on until the shaking stops." },
          { title: "Guide people out to an open area, away from glass, walls and wires." },
          { title: "Check for injuries and fire, then report to your Supervisor and the store manager." },
        ],
      },
      {
        type: "steps",
        title: "Robbery / hold-up",
        items: [
          { title: "Do not resist or fight. Keep your hands where they can see them." },
          { title: "Remember faces, clothes, weapons, vehicle and the way they ran." },
          { title: "When they are gone and it is safe: call 911, then your Supervisor. Keep people away from what the robbers touched." },
        ],
      },
      {
        type: "steps",
        title: "Medical emergency",
        items: [
          { title: "Make sure the area is safe. Call 911 if the person is badly hurt or not breathing." },
          { title: "Give first aid only if you are trained. Do not move the person unless they are in danger." },
          { title: "Tell your Supervisor and the store manager, and stay with the person until help arrives." },
        ],
      },
      {
        type: "steps",
        title: "Bomb threat",
        items: [
          { title: "Do not touch or move a suspicious item, and keep people away from it." },
          { title: "Do not use your radio or phone near the item." },
          { title: "Call 911 and your Supervisor, and follow the store manager's evacuation." },
        ],
      },
      { type: "text", text: "Threat by phone? Write down the exact words, the time and how the caller sounded." },
      {
        type: "steps",
        title: "Flood",
        items: [
          { title: "Move people and equipment to higher ground. Switch off power only if you are dry and it is safe." },
          { title: "Tell your Supervisor and the store manager." },
          { title: "Stay on post unless you are told to evacuate, and avoid walking through flood water." },
        ],
      },
      {
        type: "rules",
        title: "Never",
        items: [
          { text: "Leave your post, except when everyone evacuates." },
          { text: "Chase a suspect." },
          { text: "Fight an armed person." },
          { text: "Talk to the media. Send them to the store manager." },
          { text: "Post photos or videos of the emergency online." },
        ],
      },
      { type: "text", text: "After every emergency: send the incident text and file the incident report in the app." },
      { type: "topicLink", sectionId: "report-incident", label: "See Report an Incident" },
    ],
  },

  {
    id: "report-incident",
    audience: "guard",
    title: "Report an Incident",
    icon: "Siren",
    summary: "Text every incident or violation within 5 minutes, with the 5 W's.",
    blocks: [
      {
        type: "callout",
        tone: "danger",
        title: "Within 5 minutes",
        text: "Text every illegal or unusual incident, or standards violation, within 5 minutes of seeing or learning about it, with complete 5 W's (What, Who, Where, When, Why).",
      },
      {
        type: "text",
        text: "Your report goes to your SIC (Shift-in-Charge), your Supervisor, Discipline and Post Deployment.",
      },
      {
        type: "callout",
        tone: "danger",
        title: "Critical incident",
        text: `If the incident is critical (someone is hurt or killed, property is damaged, or another serious incident such as a fire, robbery or bomb threat), also text Sir ${contactFirstName("head-4")}, Sir ${contactFirstName("head-1")}, Sir ${contactFirstName("head-5")} and the President.`,
      },
      { type: "contacts", title: "Critical incidents: also text", ids: ["head-4", "head-1", "head-5", "senior-2"] },
      {
        type: "template",
        template: {
          id: "incident-5w",
          title: "Incident report (5 W's)",
          sendTo: ["sic", "supervisor", "discipline", "post-deployment"],
          body: [
            "INCIDENT REPORT",
            "What:",
            "Who:",
            "Where:",
            "When:",
            "Why:",
            "Reported by (leave blank for a confidential report):",
          ].join("\n"),
          example: [
            "INCIDENT REPORT",
            "What: Guard sleeping on post",
            "Who: SG Reyes",
            "Where: Gate 2, ABC Tower",
            "When: Nov 12, 0215H",
            "Why: Seen during roving, no reliever at the gate",
            "Reported by (leave blank for a confidential report):",
          ].join("\n"),
        },
      },
      {
        type: "appLink",
        for: "guard",
        label: "File a UIR under your account",
        href: "/dashboard/reports/guard/uir/new",
        note: "This report carries your name. Text the 5 W's within 5 minutes first.",
      },
      {
        type: "rules",
        items: [
          { text: "You may use a new SIM card to report confidential information without revealing who you are." },
          {
            text: "A confirmed report is rewarded: one of your past offenses is reduced, and you get ₱1,000 if the violator is suspended or ₱2,000 if the violator is dismissed. The reward can be sent as load to your anonymous SIM.",
          },
          {
            text: "A late report, or one with incomplete 5 W's, is a violation.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Actively covering up a co-guard's violation gets you the same penalty as the guard who broke the rule.",
            consequence: "Same penalty as the violator",
          },
          {
            text: "Not reporting a co-guard's violation that you saw or knew about.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
        ],
      },
    ],
  },

  {
    id: "offenses-penalties",
    audience: "guard",
    title: "Offenses & Penalties",
    icon: "Gavel",
    summary: "The penalty ladder, the offenses that come up most, and the full list of 46.",
    blocks: [
      {
        type: "table",
        title: "The penalty ladder",
        columns: ["Offense", "Penalty"],
        rows: [
          ["1st offense", "5 days' suspension"],
          ["2nd offense", "10 days' suspension"],
          ["3rd offense", "15 days' suspension"],
          ["4th offense", "Dismissal"],
        ],
      },
      {
        type: "rules",
        title: "How penalties work",
        items: [
          { text: "An offense is cleared from your record after 2 years." },
          {
            text: "Some offenses mean dismissal on the 1st offense. They are marked \"Dismissal on the 1st offense\" below.",
            consequence: "No ladder: dismissal at once",
          },
          { text: "The same schedule applies at every client and every detachment." },
          {
            text: "An \"I Will\" penalty must be finished before your pay is released.",
            consequence: "Pay is held until it is done",
          },
          {
            text: "A first uniform offense is a Warning & Promissory. The suspension ladder starts after that.",
          },
          {
            text: "Your detachment urgently needs guards? You may write a \"Request for deferment of suspension\".",
          },
        ],
      },
      {
        type: "rules",
        title: "Most common offenses",
        items: [
          {
            text: "AWOL: absent without notice, a text or call less than 2 hours before duty or none at all, no leave update, or incomplete or invalid proof.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Late: arriving after your shift start is disobedience to a lawful order. 16 minutes or more late is AWOL.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
            example: "Shift starts 0700H, you arrive 0710H: late. You arrive 0716H: AWOL.",
          },
          {
            text: "Leaving your post for 1–15 minutes without notice (temporary abandonment). Long breaks without permission count too.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Leaving your post for 16 minutes or more (permanent abandonment).",
            consequence: "Dismissal on the 1st offense",
          },
          {
            text: "Leaving before your reliever has taken over.",
            consequence: "Abandonment of post: the ladder, or dismissal if you are away 16 minutes or more",
          },
          {
            text: "Sleeping on duty while sitting.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Sleeping on duty while lying down.",
            consequence: "Dismissal on the 1st offense",
          },
          {
            text: "Using your cellphone on duty, other than a required report (see On Post).",
            consequence: "Dismissal on the 1st offense",
          },
          {
            text: "Uniform and haircut: unpressed, dirty or incomplete uniform, or a haircut that is not to standard. Haircut 0 x 1 for male guards. Female guards: hair neatly tied up.",
            consequence: "1st offense: Warning & Promissory. Then 5, 10, 15 days' suspension",
          },
          {
            text: "Logbook and turnover: early, late or missing entries, or no entry for the turnover of post.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "A late, incomplete or missing 5-minute incident report, including not reporting an emergency, loss, pilferage or breakage in your area. A missed report that caused serious damage can mean dismissal.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Biometrics: you may have only one fingerprint on the machine. Tampering with it, or registering a second fingerprint, is payroll padding.",
            consequence: "Dismissal on the 1st offense",
          },
          {
            text: "Taking, eating or giving away any client product or food, leftovers too, without authorization.",
            consequence: "Dismissal on the 1st offense",
          },
          {
            text: "Late to guard mounting 3 times within 30 days.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Unauthorized leave: going on vacation leave without the approval text, or extending a leave without authorization.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Disobedience to a lawful order: refusing overtime despite ample notice, refusing a post assignment, not following lawful procedures, or no sound-off text.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
        ],
      },
      { type: "topicLink", sectionId: "absent-awol", label: "See Sick or Emergency? Avoid AWOL" },
      {
        type: "text",
        text: "Full list: every offense in the Code of Discipline, by category A to H.",
      },
      ...OFFENSE_CATEGORIES.map((c) => ({
        type: "table" as const,
        title: c.title,
        columns: ["Offense", "What it means", "Penalty"],
        rows: c.rows,
      })),
    ],
  },

  {
    id: "absent-awol",
    audience: "guard",
    title: "Sick or Emergency? Avoid AWOL",
    icon: "ShieldAlert",
    summary: "The 4 AWOL Barriers, and the texts to send when you can't report.",
    blocks: [
      {
        type: "rules",
        title: "The 4 AWOL Barriers",
        numbered: true,
        items: AWOL_BARRIERS,
      },
      {
        type: "callout",
        tone: "danger",
        title: "Miss one = AWOL",
        text: "Miss any of the 4 and your leave is treated as AWOL. You will recite all 4 to your Supervisor before your first duty back.",
      },
      {
        type: "template",
        template: {
          id: "leave-application",
          title: "Leave application (send first)",
          sendTo: ["supervisor", "post-deployment"],
          body: [
            "LEAVE APPLICATION",
            "What: [Leave type: Sick Leave|Emergency Leave] Application",
            "Who: [Prefix: SG|LG] [Full name]",
            "Where: [Detachment]",
            "When: [Date of leave]",
            "Why: [Reason]",
            "Date/Time Texted Post Deployment:",
            "Date/Time Texted Supervisor:",
            "Date/Time Called Supervisor:",
          ].join("\n"),
          example: [
            "LEAVE APPLICATION",
            "What: Sick Leave Application",
            "Who: SG Juan Dela Cruz",
            "Where: McDonald's Town Center",
            "When: June 3",
            "Why: High fever and flu",
            "Date/Time Texted Post Deployment:",
            "Date/Time Texted Supervisor:",
            "Date/Time Called Supervisor:",
          ].join("\n"),
        },
      },
      {
        type: "callout",
        tone: "warning",
        title: "Not an emergency",
        text: "These are not emergencies: birthday, baptism (binyag), anniversary, visiting family. Emergency leave is only for events you could not foresee, with documents to prove it.",
      },
      {
        type: "text",
        text: 'No doctor yet? Write "None yet" on those lines. Do not leave the report unsent.',
      },
      {
        type: "template",
        template: {
          id: "sl-status-3rd-day",
          title: "Every 3rd day: Sick leave status",
          sendTo: ["supervisor"],
          body: [
            "3RD DAY SICK LEAVE STATUS REPORT",
            "Guard Name:",
            "Detachment:",
            "Contact No.:",
            "Sickness:",
            "Other Symptoms:",
            "Consultation Date:",
            "Clinic Name:",
            "Clinic Contact No.:",
            "Doctor's Name / Contact No.:",
            "Doctor's License / Physician No.:",
            "Diagnosis:",
            "Laboratory Test and Result:",
            "Medicine Prescribed:",
            "Total Cost:",
            "Recovery Days Recommended by Doctor:",
            "Date Start:",
            "Date End (Report to Detachment):",
            "How you are today:",
          ].join("\n"),
        },
      },
      {
        type: "template",
        template: {
          id: "el-status-3rd-day",
          title: "Every 3rd day: Emergency leave status",
          sendTo: ["supervisor"],
          body: [
            "3RD DAY EMERGENCY LEAVE STATUS REPORT",
            "Guard Name:",
            "Detachment:",
            "Reason:",
            "Estimated Days to Resume Duty:",
            "Other Details:",
            "Documents to Present on Return:",
            "Date Start:",
            "Date End (Report to Detachment):",
            "How you are today:",
          ].join("\n"),
        },
      },
    ],
  },

  {
    id: "back-to-duty",
    audience: "guard",
    title: "Back to Duty",
    icon: "UserCheck",
    summary: "What to do before your first duty after sick or emergency leave.",
    blocks: [
      {
        type: "steps",
        items: [
          {
            title: "Report to your Supervisor before your first duty",
            text: "Bring your proof. Recite the 4 AWOL Barriers. Your Supervisor checks them and sends a Back to Duty request to Post Deployment and Discipline.",
          },
          {
            title: "Wait until your return is confirmed",
            text: "Your Supervisor tells you when to go to the office. Do not report for duty before this.",
          },
          {
            title: "Take the oral exam at the office",
            text: "Come in complete uniform with a proper haircut. The Deployment Officer tests you on the General Orders, Ethics and Conduct, then gives you your assignment order.",
          },
          {
            title: "Give your assignment order to your Supervisor",
            text: "On your first day back, before you take your post.",
          },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a Back to Duty request",
        href: "/dashboard/supervisors-portal/movements-requests?file=request_back_to_duty",
        note: "Also record the return in EagleWatch.",
      },
    ],
  },

  {
    id: "day-off",
    audience: "guard",
    title: "Day-off",
    icon: "CalendarDays",
    summary: "Day-off cancelled? Call and text your Supervisor 2 hours before the shift. The guard with the most straight duty days goes first.",
    blocks: [
      {
        type: "rules",
        items: [
          {
            text: "Confirm every day-off with your Supervisor by call and text within 15 minutes of your regular duty start (by 0715H for a 0700H duty, by 1915H for a 1900H duty).",
            consequence: "Unconfirmed day-off = unauthorized day-off = AWOL",
          },
          {
            text: "Day-off cancelled and you will work? Call and text your Supervisor at least 2 hours before the shift.",
          },
          {
            text: "Stay reachable by phone on your day-off. Your Supervisor may need to recall you.",
            consequence: "5, 10, 15 days' suspension, then dismissal",
          },
          {
            text: "Holy Hour (your rest time): a day-shift guard is not called from 2100H to 0400H, and a night-shift guard is not called from 0900H to 1600H.",
          },
          {
            text: "Day-offs follow MDBDDO (Man Days Before Duty Day-off): the guard with the most straight duty days since their last day-off gets the next day-off.",
          },
          {
            text: "Need to swap day-offs with another guard? Ask your Supervisor. Your Supervisor files the swap request in EagleWatch.",
          },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a day-off swap for a guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=swap_day_off",
        note: "For two guards who agreed to swap day-offs.",
      },
      {
        type: "rules",
        title: "Why MDBDDO",
        items: [
          { text: "Guards with the longest run of duty get priority." },
          { text: "No favoritism (bata-bata, palakasan) from special requests." },
          { text: "You can predict your day-off and plan ahead." },
          { text: "Supervisors can make the schedule more easily." },
        ],
      },
      {
        type: "callout",
        tone: "info",
        title: "Need a day-off outside MDBDDO?",
        text: "Use a Vacation Leave, or an Emergency Leave if it's a real emergency with proof.",
      },
      { type: "topicLink", sectionId: "vacation-leave", label: "File a Vacation Leave" },
      {
        type: "callout",
        tone: "warning",
        title: "Hazard pay",
        text: "Hazard pay applies only when a guard goes AWOL. If a guard goes AWOL and a guard on day-off is recalled to cover, the AWOL guard gives the covering guard hazard pay equal to one day's salary. It is paid through an ATD (Authority to Deduct) form. A guard recalled to cover sick or emergency leave gets no hazard pay.",
      },
    ],
  },

  {
    id: "vacation-leave",
    audience: "guard",
    title: "Vacation Leave",
    icon: "Plane",
    summary: "Who can take VL, when to file, and how to get it approved.",
    blocks: [
      {
        type: "rules",
        title: "You can apply if",
        items: [
          { text: "You have regular status, with at least 6 months of continuous, uninterrupted duty." },
          { text: "You had no VL in the last 6 months." },
          { text: "Your request is 7 days or less, not counting travel time." },
          { text: "Your dates are outside Holy Week and outside December 10 – January 10." },
        ],
      },
      {
        type: "text",
        text: "The main test is manpower: your detachment must still meet the 6:1 (one reliever for every 6 guards) requirement on your VL dates. If it doesn't, you can still use a referral privilege, as long as no post goes unmanned.",
      },
      {
        type: "callout",
        tone: "info",
        title: "Referral privilege",
        text: "5 days of VL for each recruit you referred. You get the 5 days once your recruit completes 30 working days. The recruit must still be on active duty, and you must not have used that recruit for a VL already.",
      },
      {
        type: "callout",
        tone: "danger",
        title: "No approval text, no leave",
        text: "Going on VL without the approval message from Post Deployment and the Deployment Manager is unauthorized leave. It is punished with 5, 10, 15 days' suspension, then dismissal on the 4th offense.",
      },
      {
        type: "steps",
        title: "How to apply",
        items: [
          {
            title: "Ask your Supervisor first",
            text: "Your Supervisor checks manpower and tells you if they can recommend your dates.",
          },
          {
            title: "At least 1 month before",
            text: "Give your Supervisor your VL form or request letter. Your Supervisor signs it and files it.",
          },
          {
            title: "Wait for the approval text from Post Deployment and the Deployment Manager",
            text: "You should have it at least 5 days before your VL. Nothing 5 days before? Follow up with your Supervisor. Do not leave without it.",
          },
          {
            title: "Buy tickets only after the approval text",
            text: "A ticket bought earlier will not be accepted as a reason to approve. Using a ticket already bought to push for approval is treated as manipulation (conduct unbecoming).",
          },
          {
            title: "Return on the approved date",
            text: "No extensions, except an emergency with proof (follow the 4 AWOL Barriers).",
          },
        ],
      },
      {
        type: "text",
        text: "You cannot file VL in the app. Give your VL form to your Supervisor, who files it for you.",
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a VL request for a guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=vacation_leave",
        note: "Also file the VL request in EagleWatch after you recommend it.",
      },
    ],
  },

  {
    id: "uniform-documents",
    audience: "guard",
    title: "Uniform & Documents",
    icon: "Shirt",
    summary: "Documents to keep on you and at every entrance, uniform sets and haircut.",
    blocks: [
      {
        type: "checklist",
        title: "Keep on you or within reach",
        items: [
          "Original and valid security license",
          "Firearm license (LRR)",
          "DDO (Duty Detail Order) with firearm code",
          "Uniform permit (Barong or Type B uniform only)",
          "ATM card (for salary and emergency cash advance)",
        ],
      },
      {
        type: "checklist",
        title: "A copy at every entrance",
        items: ["DDO", "Firearm license", "Uniform permit"],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "View Duty Detail Orders (DDO)",
        href: "/dashboard/supervisors-portal/ddo",
        note: "Supervisors: the DDOs on file for your detachments.",
      },
      {
        type: "callout",
        tone: "warning",
        text: "If SOSIA (the PNP office that inspects security agencies) inspects and a document is missing at an entrance, you are liable for the cash penalty.",
      },
      {
        type: "rules",
        title: "Uniform and haircut",
        items: [
          { text: "Keep 2 complete, proper sets of uniform, so you always have a clean backup and they don't wear out quickly." },
          { text: "You should receive a new set every 6 months. If you don't, tell your Supervisor or Materials." },
          { text: "Haircut every week. Haircut 0 x 1 (male guards). Female guards: hair neatly tied up." },
          {
            text: "Shine your buckle, badge, whistle and collar pins every day.",
            consequence: "Substandard uniform: Warning & Promissory first, then 5, 10, 15 days' suspension",
          },
        ],
      },
      {
        type: "rules",
        title: "Checked at every guard mounting",
        items: [
          { text: "Haircut" },
          { text: "Uniform and paraphernalia" },
          { text: "Bearing" },
          { text: "PPE" },
        ],
      },
      {
        type: "rules",
        title: "When your security licence expires",
        items: [
          { text: "You get a reminder 30 days before your licence expires. Renew it before then." },
          { text: "With an expired licence you cannot continue duty until the licence is processed (offense A16: Duty with an expired license)." },
          { text: "Call the Training Officer for help with the renewal." },
          { text: "Renewed? Send a photo of the renewed licence in My Documents, and give the hard copy of the LESP documents to the office. The office keeps it." },
        ],
      },
      { type: "appLink", for: "guard", label: "Open My Documents", href: "/dashboard/documents" },
      { type: "contacts", ids: ["training-officer", "materials"] },
    ],
  },

  {
    id: "pay-benefits",
    audience: "guard",
    title: "Pay & Benefits",
    icon: "Wallet",
    summary: "You are paid by ATM twice a month. Pay questions go to your Supervisor first.",
    blocks: [
      {
        type: "text",
        text: "You are paid through your ATM, twice a month. Each pay covers one cut-off (about 15 days). Payday is about 4 working days after your cut-off ends. The exact dates depend on your detachment's payroll batch: ask your Supervisor for your dates.",
      },
      {
        type: "rules",
        items: [
          { text: "No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty." },
        ],
      },
      {
        type: "steps",
        title: "Pay looks wrong?",
        items: [
          { title: "Talk to your Supervisor first", text: "Follow the escalation steps in Concerns & Escalation." },
          { title: "Your Supervisor checks it with Payroll", text: "Payroll handles salary concerns (see Contacts)." },
        ],
      },
      { type: "topicLink", sectionId: "concerns", label: "See Concerns & Escalation" },
      { type: "topicLink", sectionId: "contacts", label: "See Contacts" },
      {
        type: "steps",
        title: "Cash advance (emergencies only)",
        items: [
          { title: "Ask your Supervisor", text: "A cash advance is only for an emergency." },
          { title: "Your Supervisor talks to the Benefits officer" },
          { title: "You need enough receivables", text: "Not enough? You need a guarantor." },
          { title: "Negative net worth in payroll?", text: "You sign a promissory note." },
        ],
      },
      {
        type: "callout",
        tone: "info",
        title: "Deductions",
        text: "Standard deductions are SSS, PhilHealth and Pag-IBIG. Anything you signed an ATD (Authority to Deduct) for, such as hazard pay after an AWOL, is also deducted. Questions about deductions: Payables / Receivables (see Contacts).",
      },
      {
        type: "rules",
        title: "Money between guards",
        items: [
          { text: "Do not lend money to or borrow money from another guard." },
          {
            text: "5-6 lending (lending money at a high interest) is not allowed.",
            consequence: "You can be dismissed",
          },
        ],
      },
    ],
  },

  {
    id: "concerns",
    audience: "guard",
    title: "Concerns & Escalation",
    icon: "MessagesSquare",
    summary: "Who to go to with a request, complaint or question, in order.",
    blocks: [
      {
        type: "steps",
        title: "Go up one step only if you're not satisfied",
        items: [
          { title: "SIC (Shift-in-Charge)", text: "Your first contact for any concern." },
          { title: "Supervisor", text: "The Supervisor of your detachment." },
          { title: "The concerned department", text: "Payroll for salary, Benefits for SSS, etc." },
          { title: "Department Heads", text: "Deployment/Operations, HR, Accounting, Senior Operations." },
          { title: "Senior Management", text: "Comptroller, President." },
        ],
      },
      { type: "topicLink", sectionId: "contacts", label: "See Contacts" },
      {
        type: "callout",
        tone: "info",
        text: "Make sure every text gets a reply. No reply? Text again, then call.",
      },
      {
        type: "text",
        text: "Text your concern in this format so nothing is missed.",
      },
      {
        type: "template",
        template: {
          id: "concern-request",
          title: "Concern / well-being request",
          sendTo: ["sic", "supervisor"],
          body: [
            "GUARD CONCERN",
            "Detachment:",
            "Pangalan ng Gwardiya:",
            "Paksa ng Problema:",
            "Ano ang Inaasahan ng Gwardiya:",
            "Mga Detalye at Dokumento:",
          ].join("\n"),
          example: [
            "GUARD CONCERN",
            "Detachment: Accenture Gateway 2",
            "Pangalan ng Gwardiya:",
            "Paksa ng Problema: Claim of paternity leave",
            "Ano ang Inaasahan ng Gwardiya: Agarang matanggap ang paternity leave benefit",
            "Mga Detalye at Dokumento:",
          ].join("\n"),
        },
      },
    ],
  },

  {
    id: "contacts",
    audience: "guard",
    title: "Contacts",
    icon: "Phone",
    summary: "Tap to call or text any EagleWatch department.",
    blocks: [
      { type: "contacts", title: "Emergency numbers", ids: ["emergency-911", "red-cross-143"] },
      {
        type: "contacts",
        title: "Departments",
        ids: [
          "post-deployment",
          "deployment",
          "pre-deployment",
          "discipline",
          "payroll",
          "benefits",
          "payables",
          "materials",
          "medical",
          "recruitment",
          "manhour-receiving",
          "manhour-dmc-auditor",
          "manhour-biometrics",
          "training-officer",
        ],
      },
      { type: "contacts", title: "Department Heads", ids: ["head-1", "head-2", "head-3", "head-4", "head-5"] },
      { type: "contacts", title: "Senior Management", ids: ["senior-1", "senior-2"] },
    ],
  },

  // ===================== SUPERVISOR / SIC SECTIONS =====================
  {
    id: "sup-guard-cant-report",
    audience: "supervisor",
    title: "When a Guard Can't Report",
    icon: "PhoneIncoming",
    summary: "A guard's sick or emergency text arrives: validate, cover the post, record the leave.",
    blocks: [
      {
        type: "steps",
        items: [
          {
            title: "Take the validating call",
            text: "The guard must call you right away. Note the time of the call: it goes in the Back to Duty screening.",
          },
          {
            title: "Check the guard's leave text",
            text: "It must have the 5 W's (What, Who, Where, When, Why) and must also have gone to Post Deployment, at least 2 hours before duty.",
          },
          {
            title: "Recall the guard on day-off",
            text: "Recall a guard on day-off to cover the post. Hazard pay applies only if the absent guard goes AWOL: the AWOL guard gives the covering guard hazard pay equal to one day's salary, paid through an ATD (Authority to Deduct) form. A guard recalled to cover sick or emergency leave gets no hazard pay.",
          },
          {
            title: "Record the leave in EagleWatch",
            text: "Use the buttons below, or ask your Supervisor to file it if you don't see them.",
          },
          {
            title: "Track the status updates",
            text: "The guard sends you an update every 3rd day of the leave (day 3, 6, 9 and so on) until back. Keep the dates: you need them for the Back to Duty screening.",
          },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a sick leave for a guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=on_sick_leave",
        note: "Also record the leave in EagleWatch. The guard's texts are still required.",
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File an emergency leave for a guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=on_emergency_leave",
        note: "Also record the leave in EagleWatch. The guard's texts are still required.",
      },
      {
        type: "text",
        text: "Does a duty run past 12 hours because of this? Send the Beyond 12 Hours Report.",
      },
      { type: "topicLink", sectionId: "sup-beyond-12", label: "Beyond 12 Hours Report" },
    ],
  },

  {
    id: "sup-back-to-duty",
    audience: "supervisor",
    title: "Back to Duty Screening",
    icon: "ClipboardCheck",
    summary: "Screen returning guards against the 4 AWOL Barriers.",
    blocks: [
      {
        type: "steps",
        items: [
          { title: "Ask the guard to recite the 4 AWOL Barriers", text: "Before the guard's first duty back." },
          { title: "Request Back to Duty in EagleWatch", text: "Use the button below, or ask your Supervisor to file it if you don't see one." },
          { title: "Send the screening text", text: "To Post Deployment and Discipline." },
          {
            title: "Send the RDO recommendation",
            text: "Only if the guard passed all 4 barriers. RDO (Return to Duty Order) is the office term for Back to Duty.",
          },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a Back to Duty request",
        href: "/dashboard/supervisors-portal/movements-requests?file=request_back_to_duty",
        note: "Then send the screening text below to Post Deployment and Discipline.",
      },
      {
        type: "template",
        template: {
          id: "btd-screening",
          title: "4 AWOL Barriers screening",
          sendTo: ["post-deployment", "discipline"],
          body: [
            "GUARD RETURNING FROM LEAVE - 4 AWOL BARRIERS SCREENING",
            "A. Basic Info",
            "Name of Guard:",
            "Detachment:",
            "B. Initial Screening",
            "Start of Leave:",
            "End of Leave (Report to Detachment):",
            "Duration:",
            "Reason for Leave:",
            "Time of Duty:",
            "Shift: [Shift: Day shift|Night shift]",
            "Current Reliever:",
            "C. Policy Screening",
            "Time Texted Post Deployment:",
            "Time Texted Supervisor:",
            "Time Called Supervisor:",
            "1st Leave Update (date):",
            "2nd Leave Update (date):",
            "3rd Leave Update (date):",
            "Proof Presented (with date):",
            "D. Violation Observed:",
            "E. Supervisor Recommendation:",
            "Reported by:",
          ].join("\n"),
        },
      },
      {
        type: "template",
        template: {
          id: "rdo-recommendation",
          title: "Return to Duty Order (RDO) recommendation - if the guard passed",
          sendTo: ["post-deployment", "discipline"],
          body: [
            "What: RDO",
            "Who: [Prefix: SG|LG] [Surname, First name]",
            "Why: Guard complied with the 4 AWOL Barriers for [Leave type: Sick Leave|Emergency Leave]",
            "1) Texted 5 W's at least 2 hours before duty - Time texted Post Deployment:",
            "   Time texted Supervisor:",
            "2) Called Supervisor to validate leave - Time called Supervisor:",
            "3) Leave status update every 3rd day - Dates:",
            "4) Evidence presented:",
            "Recommended duty start:",
            "Shift: [Shift: Day shift|Night shift]",
            "Recommended for release of assignment order",
            "- [Supervisor name]",
          ].join("\n"),
          example: [
            "What: RDO",
            "Who: SG Santos, Mark",
            "Why: Guard complied with the 4 AWOL Barriers for Sick Leave",
            "1) Texted 5 W's at least 2 hours before duty - Time texted Post Deployment:",
            "   Time texted Supervisor: 0500H",
            "2) Called Supervisor to validate leave - Time called Supervisor: 0510H",
            "3) Leave status update every 3rd day - Dates: Oct 20, 23",
            "4) Evidence presented: photo and receipt of medicine, checkup receipt, Fit to Work",
            "Recommended duty start: Oct 26",
            "Shift: Night shift",
            "Recommended for release of assignment order",
            "-",
          ].join("\n"),
        },
      },
    ],
  },

  {
    id: "sup-guard-mounting",
    audience: "supervisor",
    title: "Guard Mounting Inspection",
    icon: "ScanSearch",
    summary: "Check appearance at guard mounting, then send the report.",
    blocks: [
      {
        type: "checklist",
        title: "Check every guard",
        items: ["Haircut", "Uniform and paraphernalia", "Bearing", "PPE"],
      },
      {
        type: "text",
        text: "A guard who fails should not be posted, but an unmanned post is the greater risk. Send this after every guard mounting. The Supervisor / SIC (Shift-in-Charge) line is your name.",
      },
      {
        type: "template",
        template: {
          id: "after-mounting-report",
          title: "Guard Mounting Report",
          sendTo: ["post-deployment"],
          body: [
            "GUARD MOUNTING REPORT",
            "Detachment:",
            "Supervisor / SIC:",
            "Date:",
            "Incomplete Uniform and Paraphernalia:",
            "Haircut Violation:",
            "Bearing Violation:",
            "Incomplete PPE:",
            "MANPOWER REPORT",
            "  Total Regular:",
            "  Total Reliever:",
            "  Augment:",
            "  Sick Leave:",
            "  VL:",
            "  Emergency Leave:",
            "  RTB:",
            "  Suspended:",
            "  AWOL:",
          ].join("\n"),
        },
      },
    ],
  },

  {
    id: "sup-visitation",
    audience: "supervisor",
    title: "Post Visits, Breaks & Cellphones",
    icon: "Footprints",
    summary: "Post visits 4 times per 12-hour shift, the break schedule and cellphone deposits.",
    blocks: [
      {
        type: "rules",
        title: "Abandonment of post barriers",
        items: [
          { text: "Keep a break schedule: 1 hour per guard per 12-hour duty (e.g. 30 + 30), posted in the security office or another easily seen area." },
          { text: "Record every break in a logbook or form with stamp pad." },
          { text: "Visit every guard post 4 times per 12-hour shift, documented." },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "Log a post inspection",
        href: "/dashboard/supervisors-portal/inspections",
      },
      {
        type: "template",
        template: {
          id: "visitation-exemption",
          title: "4x visitation exemption",
          sendTo: ["post-deployment"],
          body: [
            "SUPERVISOR 4X VISITATION - EXEMPTION",
            "Supervisor Name:",
            "Date:",
            "Shift: [Shift: Day shift|Night shift]",
            "Detachment:",
            "Reason for Visitation Exemption:",
            "Instructed By:",
            "Start Time:",
            "End Time:",
            "Total Time Needed:",
            "Approved By:",
          ].join("\n"),
        },
      },
      {
        type: "checklist",
        title: "Cellphone barrier, every duty",
        items: [
          "List of guards who deposited their cellphones",
          "List of guards who did not",
          "Random frisking of guards who did not deposit",
        ],
      },
    ],
  },

  {
    id: "sup-beyond-12",
    audience: "supervisor",
    title: "Beyond 12 Hours Report",
    icon: "Timer",
    summary: "Report any duty that runs past 12 hours: initial, then final.",
    blocks: [
      {
        type: "text",
        text: "Send the INITIAL report as soon as a duty will run past 12 hours. Write \"To follow\" for anything not yet known. Send the FINAL report once the recalled guard has timed in and the outgoing guard has timed out. If no guard was recalled, choose \"No guard was recalled\" in the form and give the reason the guard stayed longer. Send the text and file it in EagleWatch.",
      },
      {
        type: "rules",
        items: [
          { text: "The SIC (Shift-in-Charge) or Supervisor sends the extension text within 2 hours from when the extension begins, to Post Deployment and Manhour (DMC Auditor)." },
          { text: "Split an extra 12 hours between two guards, 6 hours each." },
        ],
      },
      {
        type: "template",
        template: {
          id: "beyond-12-hours",
          title: "Beyond 12 hours report",
          sendTo: ["post-deployment", "manhour-dmc-auditor"],
          body: BEYOND_12_TEMPLATE_BODY.join("\n"),
          example: BEYOND_12_TEMPLATE_EXAMPLE.join("\n"),
        },
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File it in EagleWatch",
        href: BEYOND_12_NEW_PATH,
      },
    ],
  },

  {
    id: "sup-vl",
    audience: "supervisor",
    title: "VL Processing",
    icon: "CalendarCheck",
    summary: "How to recommend VL and file it for a guard.",
    blocks: [
      {
        type: "rules",
        items: [
          { text: "Give pre-approval at least 1 month before the VL date, after checking 6:1 (one reliever for every 6 guards) or an unused referral privilege." },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a VL request for this guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=vacation_leave",
        note: "Also file the VL request in EagleWatch after you recommend it.",
      },
      {
        type: "rules",
        items: [
          { text: "Base the number of VL days you recommend on how many relievers will be left, the longest any guard will go without a day-off, and the guard's health." },
          { text: "Follow up the VL approval message from Post Deployment and the Deployment Manager, so the guard has it at least 5 days before leaving." },
        ],
      },
    ],
  },

  {
    id: "sup-day-off",
    audience: "supervisor",
    title: "Day-off Schedule",
    icon: "CalendarClock",
    summary: "The guards' day-off order and swaps, then your own day-off by detachment type.",
    blocks: [
      {
        type: "rules",
        title: "Your guards' day-offs",
        items: [
          { text: "Follow MDBDDO (Man Days Before Duty Day-off): the guard with the most straight duty days since their last day-off gets the next day-off." },
          { text: "Every guard confirms their day-off with you by call and text within 15 minutes of their regular duty start (by 0715H for a 0700H duty, by 1915H for a 1900H duty). A day-off that is not confirmed is an unauthorized day-off and counts as AWOL." },
          { text: "A guard whose day-off is cancelled must call and text you at least 2 hours before the shift." },
          { text: "Holy Hour: do not call a day-shift guard from 2100H to 0400H, or a night-shift guard from 0900H to 1600H." },
          { text: "When a guard goes AWOL, recall a guard on day-off to cover. Hazard pay applies only in this case: the AWOL guard gives the covering guard hazard pay equal to one day's salary, paid through an ATD (Authority to Deduct) form. A guard recalled to cover sick or emergency leave gets no hazard pay." },
          { text: "Guards can swap day-offs with each other. You file the swap request in EagleWatch." },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "File a day-off swap for a guard",
        href: "/dashboard/supervisors-portal/movements-requests?file=swap_day_off",
        note: "For two guards who agreed to swap day-offs.",
      },
      {
        type: "rules",
        title: "Shift rotation and recall",
        items: [
          { text: "Rotate a guard's shift no more often than every 15 days." },
          { text: "Give the guard a day-off before a day-shift to night-shift rotation." },
          { text: "Rotate guards between covered and exposed posts." },
          { text: "Recalling a guard on day-off? Recall first the guard with the fewest duty days, and the one who lives nearest to the post." },
        ],
      },
      {
        type: "table",
        title: "Your own day-off",
        columns: ["Detachment type", "Day-off"],
        rows: [
          ["Condominium / residence", "Thursday or Friday"],
          ["All other detachments", "Saturday or Sunday"],
        ],
      },
    ],
  },

  {
    id: "sup-licences",
    audience: "supervisor",
    title: "Expired Security Licences",
    icon: "ShieldAlert",
    summary: "The licence notices you get, and what to do for a guard whose security licence expired.",
    blocks: [
      {
        type: "rules",
        title: "What you are told",
        items: [
          { text: "Every week you get one line-up of your guards whose licence has expired, and a short notice when a guard's licence newly expires in between." },
          { text: "You also get a heads-up 30 days before a guard's licence expires. The guard gets the same reminder." },
          { text: "A guard with an expired licence should be off duty. The Licences list marks them in red as \"Expired — should be off duty\"." },
        ],
      },
      {
        type: "appLink",
        for: "supervisor",
        label: "Open the Licences list",
        href: "/dashboard/supervisors-portal/expiring-files?tab=licences",
        note: "Your guards' licences, with a Last notice column showing when each guard was last told.",
      },
      {
        type: "rules",
        title: "What you can do",
        items: [
          { text: "A guard who already renewed: use \"File renewed licence photo\" on their row, and have the guard give the hard copy of the LESP documents to the office (the office keeps it)." },
          { text: "To remind guards now: tick them on the Licences list and press \"Notify now\". A guard is notified not more than once a day." },
          { text: "A guard with no licence date on file gets no notices, so they are easy to miss. On the Licences list choose \"No licence date\" under Window to see them: file the licence photo for each, and HR enters the date. You cannot send them a notice until the date is entered." },
          { text: "For help with a renewal, call the Training Officer." },
        ],
      },
      { type: "contacts", ids: ["training-officer"] },
    ],
  },

  {
    id: "sup-relay-concern",
    audience: "supervisor",
    title: "Relay a Guard's Concern",
    icon: "MessageSquareShare",
    summary: "Pass a guard's concern to the office in the full format.",
    blocks: [
      {
        type: "text",
        text: "Send it to the department that handles the concern (see Contacts), copying Post Deployment.",
      },
      {
        type: "text",
        text: "The guard gives you items 1–3, 8 and 9. Items 4–7 are yours to fill in.",
      },
      {
        type: "template",
        template: {
          id: "concern-relay",
          title: "Concern / well-being request (office format)",
          sendTo: ["post-deployment"],
          body: [
            "GUARD CONCERN / WELL-BEING REQUEST",
            "1. Detachment:",
            "2. Pangalan ng Gwardiyang may Problema:",
            "3. Paksa ng Problema:",
            "4. Petsa at Oras ng Pagsabi ng Gwardiya sa Supervisor:",
            "5. Pangalan ng EagleWatch Staff na Tumanggap ng Reklamo:",
            "6. Petsa at Oras na Ni-text ng Supervisor sa Opisina:",
            "7. Pangalan ng Office Staff na Nakatanggap ng Report:",
            "8. Ano ang Inaasahan ng Gwardiya:",
            "9. Mga Detalye at Dokumentong Kailangang Ibahagi ng Gwardiya:",
          ].join("\n"),
          example: [
            "GUARD CONCERN / WELL-BEING REQUEST",
            "1. Detachment: Accenture Gateway 2",
            "2. Pangalan ng Gwardiyang may Problema:",
            "3. Paksa ng Problema: Claim of paternity leave",
            "4. Petsa at Oras ng Pagsabi ng Gwardiya sa Supervisor:",
            "5. Pangalan ng EagleWatch Staff na Tumanggap ng Reklamo:",
            "6. Petsa at Oras na Ni-text ng Supervisor sa Opisina:",
            "7. Pangalan ng Office Staff na Nakatanggap ng Report:",
            "8. Ano ang Inaasahan ng Gwardiya: Agarang matanggap ang paternity leave benefit",
            "9. Mga Detalye at Dokumentong Kailangang Ibahagi ng Gwardiya:",
          ].join("\n"),
        },
      },
    ],
  },
] as const satisfies readonly Section[];

type SectionIdsMatchSections<T extends true> = T;
/** Compile-time check: SectionId and the ids in SECTIONS are the same set (add a section, add its id above). */
export type SectionIdsAreComplete = SectionIdsMatchSections<
  [SectionId] extends [(typeof SECTIONS)[number]["id"]]
    ? [(typeof SECTIONS)[number]["id"]] extends [SectionId]
      ? true
      : false
    : false
>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Guards see guard sections; supervisors and SICs see both. */
export function getSections(role: Audience): readonly Section[] {
  return role === "supervisor" ? SECTIONS : SECTIONS.filter((s) => s.audience === "guard");
}

// ---------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------

export interface GuideChangeItem {
  text: string;
  audience: Audience;
  /** Links the line to its topic when the viewer may read it. */
  sectionId?: SectionId;
}

export interface GuideChange {
  /** A GUIDE_VERSION value. The newest entry (first) must equal GUIDE_VERSION (a ratchet test enforces it). */
  version: string;
  /** At most 5 per audience, plain English. */
  items: readonly GuideChangeItem[];
}

/** Newest first. Shown on the guide home for 14 days after the version date. */
export const GUIDE_CHANGES: readonly GuideChange[] = [
  {
    version: "2026-11-17",
    items: [
      { audience: "guard", sectionId: "on-post", text: "Duty past 12 hours? Your Supervisor or SIC files the report in EagleWatch for you." },
      { audience: "supervisor", sectionId: "sup-beyond-12", text: "File the Beyond 12 hours report in EagleWatch: save it as Initial, then Final, and copy the text to send." },
    ],
  },
  {
    version: "2026-11-15",
    items: [
      { audience: "guard", sectionId: "uniform-documents", text: "New: what to do when your security licence expires, and the Training Officer's number." },
      { audience: "supervisor", sectionId: "sup-licences", text: "New topic: Expired Security Licences — weekly line-up, Notify now, filing a renewed licence photo." },
    ],
  },
  {
    version: "2026-11-14",
    items: [
      { audience: "guard", sectionId: "report-incident", text: `Critical incidents also go to Sir ${contactFirstName("head-4")}, Sir ${contactFirstName("head-1")}, Sir ${contactFirstName("head-5")} and the President.` },
      { audience: "guard", sectionId: "report-incident", text: "A late or incomplete report gets 5, 10, 15 days' suspension, then dismissal. Covering up a violation gets the violator's penalty." },
      { audience: "guard", sectionId: "day-off", text: "Confirm your day-off within 15 minutes of your duty start (by 0715H or 1915H)." },
      { audience: "guard", sectionId: "on-post", text: "Duty past 12 hours? Tell your SIC or Supervisor at once." },
      { audience: "supervisor", sectionId: "sup-beyond-12", text: "Send the extension text to Post Deployment and Manhour within 2 hours from when the extension begins." },
      { audience: "supervisor", sectionId: "sup-day-off", text: "Guards confirm a day-off within 15 minutes of their duty start." },
      { audience: "supervisor", sectionId: "sup-back-to-duty", text: "If you do not see the filing button, ask your Supervisor to file it. This applies to Back to Duty and sick or emergency leave." },
    ],
  },
  {
    version: "2026-11-13",
    items: [
      { audience: "guard", sectionId: "offenses-penalties", text: "New topic: Offenses & Penalties. The penalty ladder, the most common offenses and the full list of 46." },
      { audience: "guard", sectionId: "day-off", text: "A day-off you did not confirm by call and text counts as AWOL." },
      { audience: "guard", sectionId: "vacation-leave", text: "Vacation Leave without the approval text is now punished with 5, 10, 15 days' suspension, then dismissal on the 4th offense." },
      { audience: "guard", sectionId: "vacation-leave", text: "Referral privilege: you get the 5 days of VL once your recruit completes 30 working days." },
      { audience: "guard", sectionId: "on-post", text: "More rules added to On Post, Day-off, Uniform & Documents and Pay & Benefits, such as logbook times, Holy Hour, lending and the cash advance promissory note." },
      { audience: "supervisor", sectionId: "sup-day-off", text: "Day-off Schedule now has the shift rotation and recall rules, and the unconfirmed day-off rule." },
      { audience: "supervisor", sectionId: "sup-beyond-12", text: "Beyond 12 Hours Report: send within 2 hours and split an extra 12 hours into two 6-hour covers." },
    ],
  },
  {
    version: "2026-11-12",
    items: [
      { audience: "guard", sectionId: "day-off", text: "You may swap your day off. Ask your Supervisor first." },
      { audience: "guard", sectionId: "start-of-shift", text: "Arriving after your shift start time counts as late." },
      { audience: "guard", sectionId: "vacation-leave", text: "Vacation Leave is approved by Post Deployment and the Deployment Manager." },
      { audience: "guard", sectionId: "emergencies", text: "New topics: End of Shift, Emergencies on Post, Pay & Benefits." },
      { audience: "supervisor", sectionId: "sup-guard-cant-report", text: "New topic: When a Guard Can't Report." },
      { audience: "supervisor", sectionId: "sup-vl", text: "New topic: VL Processing." },
      { audience: "supervisor", sectionId: "sup-day-off", text: "New topic: Day-off Schedule." },
      { audience: "supervisor", sectionId: "sup-back-to-duty", text: "File a guard's Back to Duty request in the app. The Google Form is no longer used." },
      { audience: "supervisor", sectionId: "sup-relay-concern", text: "New topic: Relay a Guard's Concern." },
    ],
  },
];

/**
 * The newest entry's items for this audience. Guards never receive a supervisor item; a supervisor view gets
 * both. Null when the newest entry has nothing for the viewer.
 */
export function getLatestGuideChange(audience: Audience): { version: string; items: GuideChangeItem[] } | null {
  const latest = GUIDE_CHANGES[0];
  if (!latest) return null;
  const items = latest.items.filter((i) => audience === "supervisor" || i.audience === "guard");
  return items.length > 0 ? { version: latest.version, items } : null;
}
