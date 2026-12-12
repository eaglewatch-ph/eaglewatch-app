"use client";

/**
 * <TemplateCard /> renders one text-format template from the guard guide.
 *
 *   Blank format tab: the blank format + "Copy template" (paste into SMS / Viber).
 *   Fill in and send tab: a short form (name, detachment, date, time pre-filled),
 *                 a live preview, "Copy message" and "Text <recipient>".
 *
 * Privacy: values typed into the form live in this component's state. They are
 * never logged or sent anywhere by the app; the guard sends the finished message
 * from their own SMS app. The one exception is a per-user draft in localStorage
 * (see lib/guard-guide/template-draft.ts): written only when the page passes the
 * signed-in user's id AND the session cookie still names that user, under that
 * user's own key, for 12 hours, and only for fields the guard edited. Without a
 * `viewerId` nothing is stored. "Start over" deletes the draft; sending does not.
 *
 * Styling: Tailwind utility classes. Swap for your design system as needed.
 */

import { useId, useMemo, useState } from "react";
import { useTemplateDraft, type TemplateDraftSnapshot } from "@/lib/guard-guide/template-draft";
import ConfirmActionDialog from "@/components/ConfirmActionDialog";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";
import type { Template } from "@/lib/guard-guide/guard-guide";
import type { Contact } from "@/lib/guard-guide/contacts";
import {
  emptyFields,
  fieldInputKind,
  initialValues,
  parseTemplate,
  renderBlank,
  renderFilled,
  resolveRecipient,
  smsHref,
  type GuardProfile,
  type Values,
} from "@/lib/guard-guide/template-engine";

export interface TemplateCardProps {
  template: Template;
  /** The signed-in guard, used to pre-fill fields and resolve Supervisor/SIC */
  profile?: GuardProfile;
  /** The signed-in user's id. Without it no draft is kept. Passed by GuideBlocks. */
  viewerId?: string;
  /** GUIDE_VERSION, part of the draft key so a new guide version starts clean. Passed by GuideBlocks. */
  guideVersion?: string;
  /** The contact entries recipients resolve in: the saved copy's own offline, the bundled CONTACTS online. Passed by GuideBlocks. */
  directory?: readonly Contact[];
  /** Optional analytics hook */
  onAction?: (e: {
    templateId: string;
    action: "copy-blank" | "copy-filled" | "sms";
    recipient?: string;
  }) => void;
}

export function TemplateCard({ template, profile = {}, viewerId, guideVersion, directory, onAction }: TemplateCardProps) {
  const parsed = useMemo(() => parseTemplate(template.body), [template.body]);
  const blank = useMemo(() => renderBlank(parsed), [parsed]);
  const hasFields = parsed.fields.length > 0;

  const [mode, setMode] = useState<"template" | "fill">("template");
  // Filled lazily when the guard opens "Fill in", so the time is current.
  const [values, setValues] = useState<Values | null>(null);
  const [copied, setCopied] = useState<"blank" | "filled" | null>(null);
  // Set when neither clipboard path worked, so the guard gets a next step instead of silence.
  const [copyFailed, setCopyFailed] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  // Fields the guard edited (a cleared autofill field counts: never silently refill it); saved in the draft.
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  // Recipients whose "Text <name>" button was tapped (opening the SMS app is not sending).
  const [openedIds, setOpenedIds] = useState<readonly string[]>([]);
  const uid = useId();
  const panelId = `${uid}-panel`;
  const templateTabId = `${uid}-tab-template`;
  const fillTabId = `${uid}-tab-fill`;

  const current = values ?? {};
  const filled = renderFilled(parsed, current);
  const empty = emptyFields(parsed, current);
  const left = empty.length;
  // Only inline [Hint] fields leave brackets in the message; an empty "Label:" line just stays bare.
  const bracketed = empty.filter((f) => f.blank !== "").length;
  const recipients = template.sendTo.map((r) => ({ id: r, ...resolveRecipient(r, profile, directory) }));

  const fieldIds = useMemo(() => parsed.fields.map((f) => f.id), [parsed]);
  const recipientIds = useMemo(() => template.sendTo.map((r) => String(r)), [template.sendTo]);
  const snapshot: TemplateDraftSnapshot = {
    values: Object.fromEntries(parsed.fields.filter((f) => touched.has(f.id)).map((f) => [f.id, current[f.id] ?? ""])),
    opened: recipientIds.filter((id) => openedIds.includes(id)),
  };
  const draft = useTemplateDraft({
    viewerId,
    guideVersion,
    templateId: template.id,
    fieldIds,
    recipientIds,
    snapshot,
    onRestore: (saved) => {
      // Edited fields come back as typed; untouched autofill fields are re-filled from the profile and the clock.
      setValues({ ...initialValues(parsed, profile, new Date()), ...saved.values });
      setTouched(new Set(Object.keys(saved.values)));
      setOpenedIds(saved.opened);
      setMode("fill");
    },
    onDrop: () => {
      // Admission lapsed (sign-out, another account, another tab): nothing restored may stay on screen.
      setValues(null);
      setTouched(new Set());
      setOpenedIds([]);
      setConfirmReset(false);
      setCopied(null);
      setCopyFailed(false);
      setMode("template");
    },
  });

  function openFill() {
    if (!values) setValues(initialValues(parsed, profile, new Date()));
    setCopyFailed(false);
    setMode("fill");
  }

  function openTemplate() {
    setCopyFailed(false);
    setMode("template");
  }

  function resetForm() {
    if (draft.covered) return; // a doubtful session read freezes the card: no reset (it would delete the stored draft)
    setValues(initialValues(parsed, profile, new Date()));
    setTouched(new Set());
    setOpenedIds([]);
    setCopyFailed(false);
    setCopied(null);
    draft.clear();
  }

  /** "Start over" asks first only when the guard typed something the profile didn't supply. */
  function startOver() {
    if (draft.covered) return;
    const typed = parsed.fields.some((f) => !f.autofill && (current[f.id] ?? "").trim() !== "");
    if (typed) setConfirmReset(true);
    else resetForm();
  }

  function setValue(id: string, v: string) {
    setValues((prev) => ({ ...(prev ?? {}), [id]: v }));
    setTouched((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }

  function markOpened(id: string) {
    setOpenedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }

  async function copy(text: string, kind: "blank" | "filled") {
    if (await copyText(text)) {
      setCopyFailed(false);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 2000);
      onAction?.({ templateId: template.id, action: kind === "blank" ? "copy-blank" : "copy-filled" });
    } else {
      setCopied(null);
      setCopyFailed(true);
    }
  }

  const tab = (active: boolean) =>
    `rounded-md py-2 font-medium transition ${active ? "bg-white text-slate-900 shadow-sm" : "text-slate-500"}`;
  // select-text: when copying fails the guard long-presses the message, so it must stay selectable.
  const preBase =
    "select-text whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 font-mono text-[13px] leading-relaxed text-slate-800";
  const preBox = `max-h-80 overflow-auto ${preBase}`;
  const copyFailedNote = copyFailed && (
    <p role="status" className="mt-2 text-sm font-medium text-amber-800">
      Couldn&apos;t copy. Press and hold the message below, then choose Copy.
    </p>
  );
  const exampleBlock = template.example && (
    <details className="mt-3 text-sm text-slate-600">
      <summary className={`${TAP_ALWAYS} inline-flex cursor-pointer items-center font-medium`}>See example</summary>
      <p className="mt-2 whitespace-pre-wrap">{template.example}</p>
    </details>
  );
  const phonedList = recipients.filter((r) => r.phone);
  const phoned = phonedList.length;
  const openedCount = phonedList.filter((r) => openedIds.includes(r.id)).length;
  const nextRecipient = phonedList.find((r) => !openedIds.includes(r.id));
  const primaryBtn =
    `${TAP_ALWAYS} w-full rounded-lg bg-slate-900 py-3 text-sm font-semibold text-white active:bg-slate-700`;
  const secondaryBtn =
    `${TAP_ALWAYS} flex w-full items-center justify-center rounded-lg border border-slate-300 py-3 text-center text-sm font-semibold text-slate-800 active:bg-slate-100`;

  return (
    // A doubtful session read ('covered') hides and freezes the card without unmounting it: typed text stays in state.
    <section hidden={draft.covered} inert={draft.covered} className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-col gap-2 p-4 pb-3">
        <h3 className="text-base font-semibold text-slate-900">{template.title}</h3>

        {recipients.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <span>Send to:</span>
            {recipients.map((r) =>
              r.phone ? (
                <a
                  key={r.id}
                  href={`tel:${r.phone.e164}`}
                  className={`${TAP_ALWAYS} inline-flex items-center rounded-full bg-slate-100 px-3 font-medium text-slate-700 underline`}
                >
                  {r.label}
                </a>
              ) : (
                <span key={r.id} className="font-medium text-slate-700">
                  {r.label}
                </span>
              ),
            )}
          </div>
        )}

        {hasFields && (
          <div role="tablist" className="mt-1 grid grid-cols-2 rounded-lg bg-slate-100 p-1 text-sm">
            <button
              type="button"
              role="tab"
              id={templateTabId}
              aria-selected={mode === "template"}
              aria-controls={panelId}
              className={`${TAP_ALWAYS} ${tab(mode === "template")}`}
              onClick={openTemplate}
            >
              Blank format
            </button>
            <button
              type="button"
              role="tab"
              id={fillTabId}
              aria-selected={mode === "fill"}
              aria-controls={panelId}
              className={`${TAP_ALWAYS} ${tab(mode === "fill")}`}
              onClick={openFill}
            >
              Fill in and send
            </button>
          </div>
        )}
      </header>

      <div
        id={panelId}
        role={hasFields ? "tabpanel" : undefined}
        aria-labelledby={hasFields ? (mode === "template" ? templateTabId : fillTabId) : undefined}
      >
      {mode === "template" ? (
        <div className="px-4 pb-4">
          <pre className={preBase}>{blank}</pre>
          <button type="button" className={`mt-3 ${primaryBtn}`} onClick={() => copy(blank, "blank")}>
            {copied === "blank" ? "Copied ✓" : "Copy template"}
          </button>
          {copyFailed && copyFailedNote}
          {exampleBlock}
        </div>
      ) : (
        <div className="px-4 pb-4">
          <div className="flex justify-end">
            <button type="button" className={`${TAP_ALWAYS} inline-flex items-center px-2 text-sm text-slate-500 underline`} onClick={startOver}>
              Start over
            </button>
          </div>
          <div className="flex flex-col gap-3">
            {parsed.fields.map((f) =>
              f.options ? (
                <div key={f.id} className="flex flex-col gap-1 text-sm">
                  <span className="font-medium text-slate-700">{f.label}</span>
                  <div className="flex flex-wrap gap-2">
                    {f.options.map((o) => {
                      const on = current[f.id] === o;
                      return (
                        <button
                          key={o}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setValue(f.id, on ? "" : o)}
                          className={`${TAP_ALWAYS} inline-flex items-center rounded-full border px-3 py-1.5 text-sm font-medium ${
                            on ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 text-slate-700"
                          }`}
                        >
                          {o}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <label key={f.id} className="flex flex-col gap-1 text-sm">
                  <span className="font-medium text-slate-700">{f.label}</span>
                  {/* text-base (16px) stops iOS from zooming into the field */}
                  {fieldInputKind(f.label) === "textarea" ? (
                    <textarea
                      rows={2}
                      value={current[f.id] ?? ""}
                      onChange={(e) => setValue(f.id, e.target.value)}
                      className={`${TAP_ALWAYS} rounded-lg border border-slate-300 px-3 py-2.5 text-base text-slate-900 focus:border-slate-900 focus:outline-none`}
                      autoComplete="off"
                    />
                  ) : (
                    <input
                      value={current[f.id] ?? ""}
                      onChange={(e) => setValue(f.id, e.target.value)}
                      inputMode={fieldInputKind(f.label) === "numeric" ? "numeric" : undefined}
                      className={`${TAP_ALWAYS} rounded-lg border border-slate-300 px-3 py-2.5 text-base text-slate-900 focus:border-slate-900 focus:outline-none`}
                      autoComplete="off"
                    />
                  )}
                </label>
              ),
            )}
          </div>

          <p className="mt-5 text-xs font-medium uppercase tracking-wide text-slate-500">
            Preview{left > 0 ? ` · ${left} left blank` : ""}
          </p>
          <pre className={`mt-1 ${preBox}`}>{filled}</pre>

          {bracketed > 0 && (
            <p className="mt-3 text-sm font-medium text-amber-800">
              {bracketed} {bracketed === 1 ? "blank" : "blanks"} not filled in — the message will show [brackets]
            </p>
          )}

          <div className="mt-3 flex flex-col gap-2">
            <button type="button" className={primaryBtn} onClick={() => copy(filled, "filled")}>
              {copied === "filled" ? "Copied ✓" : "Copy message"}
            </button>
            {copyFailedNote}

            {recipients.map((r) =>
              r.phone ? (
                <a
                  key={r.id}
                  className={secondaryBtn}
                  href={smsHref(r.phone.e164, filled, navigator.userAgent)}
                  onClick={() => {
                    markOpened(r.id);
                    onAction?.({ templateId: template.id, action: "sms", recipient: r.id });
                  }}
                >
                  {`Text ${r.label}${openedIds.includes(r.id) ? " · Opened ✓" : ""}`}
                </a>
              ) : (
                <p key={r.id} className="text-center text-xs text-slate-500">
                  Copy the message and send it to your {r.label}.
                </p>
              ),
            )}

            {phoned > 1 && (
              <p role="status" className="text-center text-xs text-slate-500">
                {openedCount === 0
                  ? "Tap each button and send the text in your messages app."
                  : nextRecipient
                    ? `Opened ${openedCount} of ${phoned}. Next: Text ${nextRecipient.label}.`
                    : `Opened all ${phoned}.`}
              </p>
            )}
          </div>
          {exampleBlock}
        </div>
      )}
      </div>

      <ConfirmActionDialog
        // The dialog is portaled out of the hidden/inert <section>, so it hides with it while covered. The question is
        // kept (not cancelled): it returns if the read confirms open, and onDrop clears it if admission ends.
        open={confirmReset && !draft.covered}
        onOpenChange={setConfirmReset}
        title="Start over?"
        description="This clears everything you typed in this form."
        confirmLabel="Start over"
        onConfirm={() => {
          resetForm();
          setConfirmReset(false);
        }}
      />
    </section>
  );
}

/** Clipboard copy with a fallback for older Android WebViews. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}
