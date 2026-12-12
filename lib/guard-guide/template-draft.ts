"use client";

/**
 * Keeps what a guard typed into a message template as a per-user draft on this
 * phone, so a killed tab or an app relaunch does not lose it.
 *
 * Privacy (shared phones, hard rule h11):
 *  - Nothing is read or written unless the card got a `viewerId` AND
 *    `useSessionOwnerState(viewerId)` admits (the session cookie, read now, names
 *    that user and no sign-out is latched). No viewerId means no draft at all.
 *  - The key carries the viewer id, the template id and the guide version
 *    (`ew:draft:v1:guard-guide:<template>:<version>:<viewer>`).
 *  - Admission is reactive: when it stops (sign-out latch, account change,
 *    another tab) `onDrop` clears the card's React state at once and nothing
 *    more is written; when it returns the draft is restored again. A brief
 *    doubtful read (`covered`) is not a loss: the card is hidden and writes
 *    pause, but its state and pending save are kept until the read settles.
 *  - A draft older than 12 h is refused and best-effort deleted on restore.
 *    On admission the viewer's own drafts that were never reopened (expired, or
 *    saved under an older guide version) are swept too; other users' keys are untouched.
 *  - Only what the guard edited is saved (see `buildSnapshot` in the card): an
 *    autofill field the guard never touched is left out and re-filled on restore.
 *  - Storage that throws, is full or holds junk behaves as no draft, silently.
 *  - Drafts are NOT cleared at sign-out (the offline layer keeps them by
 *    design); the owner key, the TTL and "Start over" end them.
 *
 * Restore, writes and deletes only happen in effects, handlers or timers, never
 * in render (a5).
 */

import { useEffect, useRef, useState } from "react";
import { DRAFT_PREFIX, draftKey, readDraft, removeDraft, writeDraft } from "@/lib/forms/draft-storage";
import { useSessionOwnerState } from "@/lib/offline/use-session-owner";

/** A saved template draft stops being restored after this long. */
export const TEMPLATE_DRAFT_TTL_MS = 12 * 60 * 60 * 1000;
export const TEMPLATE_DRAFT_DEBOUNCE_MS = 500;
const MAX_VALUE_LENGTH = 5000;

export interface TemplateDraftSnapshot {
  /** Only the fields the guard edited (id -> text), including edited autofill fields. */
  values: Record<string, string>;
  /** Ids of the recipients whose "Text <name>" button was tapped, in recipient order. */
  opened: string[];
}

export function templateDraftKey(templateId: string, guideVersion: string, viewerId: string): string {
  return draftKey(`guard-guide:${templateId}:${guideVersion}`, viewerId);
}

const DRAFT_KEY_ROOT = `${DRAFT_PREFIX}guard-guide:`;

/**
 * Is `version` older than `current`? Versions are ISO dates ("2026-11-06"), which order as strings. If either is not
 * a date the two cannot be ordered, so any different version counts as old (swept), as before.
 */
function isOlderVersion(version: string, current: string): boolean {
  if (version === current) return false;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  if (!ISO.test(version) || !ISO.test(current)) return true;
  return version < current;
}

/**
 * Deletes this viewer's guide drafts that can never be restored again: older than
 * the TTL, unreadable, or saved under an older guide version (an unexpired newer-version draft belongs to a newer page
 * and stays; an expired or unreadable one goes like any other). Keys of other users
 * (the key ends with the viewer id) are never touched. Storage that throws is ignored.
 */
export function sweepStaleTemplateDrafts(viewerId: string, guideVersion: string, now: number): void {
  if (typeof window === "undefined" || !viewerId) return;
  try {
    const store = window.localStorage;
    const suffix = `:${viewerId}`;
    const doomed: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (!k || !k.startsWith(DRAFT_KEY_ROOT) || !k.endsWith(suffix)) continue;
      // "<template>:<version>" sits between the root and the viewer id
      const middle = k.slice(DRAFT_KEY_ROOT.length, k.length - suffix.length);
      const version = middle.slice(middle.lastIndexOf(":") + 1);
      // A page on an older deploy must not delete a newer page's live draft: older versions always go, the current
      // and newer ones only once expired or unreadable (same rule as readDraft).
      if (isOlderVersion(version, guideVersion)) {
        doomed.push(k);
        continue;
      }
      let savedAt: unknown;
      try {
        savedAt = (JSON.parse(store.getItem(k) ?? "null") as { savedAt?: unknown } | null)?.savedAt;
      } catch {
        savedAt = undefined;
      }
      if (typeof savedAt !== "number" || now - savedAt > TEMPLATE_DRAFT_TTL_MS) doomed.push(k);
    }
    for (const k of doomed) store.removeItem(k);
  } catch {
    /* storage unavailable: nothing to sweep */
  }
}

export function isEmptySnapshot(s: TemplateDraftSnapshot): boolean {
  return Object.keys(s.values).length === 0 && s.opened.length === 0;
}

/** Validates a stored payload against the template's own field and recipient ids; anything else is dropped. */
export function parseTemplateDraft(
  data: Record<string, unknown>,
  fieldIds: readonly string[],
  recipientIds: readonly string[],
): TemplateDraftSnapshot | null {
  const rawValues = data.values;
  const rawOpened = data.opened;
  const values: Record<string, string> = {};
  if (rawValues && typeof rawValues === "object" && !Array.isArray(rawValues)) {
    for (const id of fieldIds) {
      const v = (rawValues as Record<string, unknown>)[id];
      if (typeof v === "string" && v.length <= MAX_VALUE_LENGTH) values[id] = v;
    }
  }
  const opened = Array.isArray(rawOpened) ? recipientIds.filter((id) => rawOpened.includes(id)) : [];
  const snap = { values, opened };
  return isEmptySnapshot(snap) ? null : snap;
}

interface Options {
  /** Server-provided id of the signed-in user. Absent = the feature is off. */
  viewerId?: string;
  guideVersion?: string;
  templateId: string;
  fieldIds: readonly string[];
  recipientIds: readonly string[];
  /** The card's current draftable state. */
  snapshot: TemplateDraftSnapshot;
  /** Apply a restored draft to the card's state. */
  onRestore: (snapshot: TemplateDraftSnapshot) => void;
  /** Admission stopped for good (closed, not a brief covered read): forget everything the card holds. */
  onDrop: () => void;
}

export function useTemplateDraft({
  viewerId,
  guideVersion,
  templateId,
  fieldIds,
  recipientIds,
  snapshot,
  onRestore,
  onDrop,
}: Options): { clear: () => void; covered: boolean } {
  const owner = useSessionOwnerState(viewerId);
  const key = viewerId && guideVersion ? templateDraftKey(templateId, guideVersion, viewerId) : null;
  // `covered` is a doubtful read (a torn cookie, a quick tab flip) that confirms to open or closed within ~300 ms: the card
  // stays admitted (state and pending save kept) but is hidden by the caller and writes nothing. Only `closed` drops.
  const covered = owner === "covered" && key !== null;
  const admitted = (owner === "open" || covered) && key !== null;
  const writable = admitted && !covered;

  const [ready, setReady] = useState(false);
  const json = JSON.stringify(snapshot);

  // Latest values for effects/timers that must not re-run on every render.
  const latest = useRef({ admitted, writable, key, viewerId, guideVersion, fieldIds, recipientIds, json, onRestore, onDrop });
  useEffect(() => {
    latest.current = { admitted, writable, key, viewerId, guideVersion, fieldIds, recipientIds, json, onRestore, onDrop };
  });
  // What storage holds for this key (as our serialisation), so a restore alone never rewrites (and so extends) a draft.
  const lastSaved = useRef<string | null>(null);
  const pendingFlush = useRef<(() => void) | null>(null);

  // Leaving the page inside the debounce window still saves what was typed. Declared before the restore effect: cleanups run in
  // declaration order and the restore cleanup drops the pending write.
  useEffect(() => () => pendingFlush.current?.(), []);

  // Restore on admission; forget on loss of it (the cleanup), at once.
  useEffect(() => {
    if (!admitted || !key) return;
    const cur = latest.current;
    if (cur.viewerId && cur.guideVersion) sweepStaleTemplateDrafts(cur.viewerId, cur.guideVersion, Date.now());
    const stored = readDraft(key, TEMPLATE_DRAFT_TTL_MS);
    const snap = stored ? parseTemplateDraft(stored.data, cur.fieldIds, cur.recipientIds) : null;
    // Never overwrite what the guard already typed before admission arrived.
    const typedAlready = !isEmptySnapshot(JSON.parse(cur.json) as TemplateDraftSnapshot);
    if (snap && !typedAlready) {
      lastSaved.current = JSON.stringify(snap);
      cur.onRestore(snap);
    }
    setReady(true);
    return () => {
      pendingFlush.current = null;
      lastSaved.current = null;
      setReady(false);
      latest.current.onDrop();
    };
  }, [admitted, key]);

  // Save the live snapshot, debounced; flush when the page is hidden or left. Paused while covered (the timer and listeners
  // go; the snapshot is kept in state) and rescheduled when the read confirms open again.
  useEffect(() => {
    if (!writable || !key || !ready) return;
    const data = JSON.parse(json) as TemplateDraftSnapshot;
    if (isEmptySnapshot(data)) {
      // Nothing edited any more: do not leave an older draft behind.
      if (lastSaved.current !== null) {
        removeDraft(key);
        lastSaved.current = null;
      }
      return;
    }
    if (json === lastSaved.current) return;
    const flush = () => {
      if (!latest.current.writable || latest.current.key !== key) return; // admission checked before every write
      pendingFlush.current = null;
      if (writeDraft(key, { values: data.values, opened: data.opened }, Date.now())) lastSaved.current = json;
    };
    pendingFlush.current = flush;
    const t = setTimeout(flush, TEMPLATE_DRAFT_DEBOUNCE_MS);
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [writable, key, ready, json]);

  function clear() {
    const cur = latest.current;
    if (!cur.writable || !cur.key) return; // like a save: never while covered (the owner is unconfirmed)
    pendingFlush.current = null;
    lastSaved.current = null;
    removeDraft(cur.key);
  }

  return { clear, covered };
}
