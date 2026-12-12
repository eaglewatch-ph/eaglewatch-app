import { MessageSquare, Phone as PhoneIcon } from "lucide-react";
import type { Contact, ContactId } from "@/lib/guard-guide/contacts";
import { formatPH } from "@/lib/guard-guide/template-engine";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";
import { BlockTitle } from "./BlockTitle";

const ACTION_LINK = `${TAP_ALWAYS} inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-slate-800 active:bg-slate-100`;

/**
 * Tap to call / tap to text for every number in the directory entry. `directory` is where the entries come from: the saved copy's
 * own (offline) or the bundled CONTACTS the online page passes in. This file imports no values from contacts.ts (the public offline
 * reader must not reach the bundled directory); an id missing from `directory` renders nothing.
 */
export function ContactsBlock({ title, ids, directory }: { title?: string; ids: readonly ContactId[]; directory?: readonly Contact[] }) {
  return (
    <div>
      <BlockTitle title={title} />
      <ul className="flex flex-col gap-3">
        {ids.map((id) => {
          const c = directory?.find((x) => x.id === id);
          if (!c) return null;
          return (
            <li key={c.id} className="rounded-xl border border-slate-200 bg-white p-3">
              {/* Guards look for "HR" or "Accounting", not a personal name: heads and senior management lead with the role. */}
              {c.group === "department" || c.group === "emergency" ? (
                <>
                  <p className="text-sm font-semibold text-slate-900">{c.name}</p>
                  {c.handles && <p className="text-sm text-slate-600">{c.handles}</p>}
                </>
              ) : (
                <>
                  <p className="text-sm font-semibold text-slate-900">{c.role}</p>
                  <p className="text-sm text-slate-600">{c.name}</p>
                </>
              )}
              <ul className="mt-2 flex flex-col gap-2">
                {c.phones.map((p) => {
                  const shown = formatPH(p.e164);
                  return (
                    <li key={p.e164} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="text-sm font-medium tabular-nums text-slate-800">
                        <a href={`tel:${p.e164}`} className={`${TAP_ALWAYS} inline-flex items-center underline`}>
                          {shown}
                        </a>
                        {p.network && <span className="ml-2 text-xs font-normal text-slate-500">{p.network}</span>}
                      </span>
                      <span className="flex gap-2">
                        <a href={`tel:${p.e164}`} aria-label={`Call ${c.name} ${shown}`} className={ACTION_LINK}>
                          <PhoneIcon aria-hidden="true" className="h-5 w-5" />
                          Call
                        </a>
                        {!p.shortCode && (
                          <a href={`sms:${p.e164}`} aria-label={`Text ${c.name} ${shown}`} className={ACTION_LINK}>
                            <MessageSquare aria-hidden="true" className="h-5 w-5" />
                            Text
                          </a>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
