"use client";

/**
 * A checklist whose ticks are kept on this device only (safe-storage, never
 * sent anywhere). Ticks are a convenience: with storage blocked the list still
 * works, it just forgets on reload.
 *
 * `storageKey` is built by the server renderer (namespaced by section, block
 * and GUIDE_VERSION) so this client file never imports guard-guide.ts.
 */

import { useEffect, useState } from "react";
import { readStorageJson, writeStorageJson } from "@/lib/safe-storage";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";
import { BlockTitle } from "./BlockTitle";

/** Ticked item indexes from storage; anything malformed counts as nothing ticked. */
function readTicks(storageKey: string, count: number): number[] {
  const raw = readStorageJson<unknown>(storageKey, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < count);
}

export function Checklist({
  storageKey,
  title,
  items,
}: {
  storageKey: string;
  title?: string;
  items: readonly string[];
}) {
  const [ticked, setTicked] = useState<readonly number[]>([]);

  // Restored after mount so the server render (nothing ticked) always matches
  // the first client render.
  useEffect(() => {
    setTicked(readTicks(storageKey, items.length));
  }, [storageKey, items.length]);

  function toggle(i: number) {
    const next = ticked.includes(i) ? ticked.filter((n) => n !== i) : [...ticked, i].sort((a, b) => a - b);
    setTicked(next);
    writeStorageJson(storageKey, next);
  }

  function untickAll() {
    setTicked([]);
    writeStorageJson(storageKey, []);
  }

  return (
    <div>
      <BlockTitle title={title} />
      <ul className="flex flex-col">
        {items.map((item, i) => (
          <li key={i}>
            <label className={`${TAP_ALWAYS} flex cursor-pointer items-center gap-3 py-1 text-base text-slate-800`}>
              {/* tap-ok: the wrapping label is the 44px target */}
              <input
                type="checkbox"
                checked={ticked.includes(i)}
                onChange={() => toggle(i)}
                className="h-5 w-5 shrink-0 accent-slate-900"
              />
              <span className="whitespace-pre-line leading-relaxed">{item}</span>
            </label>
          </li>
        ))}
      </ul>
      {ticked.length > 0 && (
        <button
          type="button"
          onClick={untickAll}
          className={`${TAP_ALWAYS} mt-1 inline-flex items-center text-sm text-slate-500 underline`}
        >
          Untick all
        </button>
      )}
    </div>
  );
}
