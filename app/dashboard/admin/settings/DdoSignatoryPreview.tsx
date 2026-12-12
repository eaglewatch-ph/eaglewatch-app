'use client'

import { useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import SignatureUploadField, { type SignatureFieldMap } from './SignatureUploadField'

/**
 * The DDO signatory sub-block of the Settings form: the four signatory
 * name/title inputs, a signature upload field per signatory, the two "which
 * additional signatories print" toggles, and a LIVE preview of the printed
 * signatory row that updates as you type / flip a toggle — so you can see the
 * effect before saving.
 *
 * The text inputs stay uncontrolled (defaultValue + name) so the parent <form>'s
 * FormData submission is unchanged; a delegated onInput/onChange handler mirrors
 * their current values into local state purely to drive the preview. The
 * signature images are NOT form fields: they upload through their own server
 * action and reach the preview from the server-resolved `signatures` prop.
 */
export default function DdoSignatoryPreview({
  dv, inputCls, signatures,
}: {
  dv: Record<string, string>
  inputCls: string
  signatures: SignatureFieldMap
}) {
  // `inputCls` arrives from the parent as a bare (un-tap-sized) class string —
  // dress it here rather than asking every caller to pre-dress it.
  const fieldCls = cn(inputCls, TAP_MD)
  // Preview state keyed by the exact input `name` (same keys FormData submits).
  // No names, no signatures: a person is whoever the settings say (blank until set).
  const [vals, setVals] = useState<Record<string, string | boolean>>(() => ({
    ddo_president_name: dv.ddo_president_name ?? '',
    ddo_president_title: dv.ddo_president_title ?? 'President',
    ddo_ops_manager_name: dv.ddo_ops_manager_name ?? '',
    ddo_ops_manager_title: dv.ddo_ops_manager_title ?? 'Operations Manager',
    ddo_custodian_name: dv.ddo_custodian_name ?? '',
    ddo_custodian_title: dv.ddo_custodian_title ?? 'Authorized Bonded Firearms Custodian',
    ddo_admin_officer_name: dv.ddo_admin_officer_name ?? '',
    ddo_admin_officer_title: dv.ddo_admin_officer_title ?? 'Admin Officer',
    ddo_show_custodian_signature: dv.ddo_show_custodian_signature !== 'false',
    ddo_show_admin_officer_signature: dv.ddo_show_admin_officer_signature !== 'false',
  }))

  // Delegated: any input/checkbox change inside the wrapper syncs into `vals`.
  function sync(e: React.FormEvent<HTMLDivElement>) {
    const t = e.target as HTMLInputElement
    if (!t.name) return
    setVals((v) => ({ ...v, [t.name]: t.type === 'checkbox' ? t.checked : t.value }))
  }

  const str = (k: string) => String(vals[k] ?? '')
  const showCustodian = vals.ddo_show_custodian_signature !== false
  const showAdmin = vals.ddo_show_admin_officer_signature !== false

  const cells = [
    { key: 'president', name: str('ddo_president_name'), title: str('ddo_president_title'), sig: signatures['ddo-president'].previewDataUrl, show: true },
    { key: 'ops', name: str('ddo_ops_manager_name'), title: str('ddo_ops_manager_title'), sig: signatures['ddo-ops-manager'].previewDataUrl, show: true },
    { key: 'custodian', name: str('ddo_custodian_name'), title: str('ddo_custodian_title'), sig: signatures['ddo-custodian'].previewDataUrl, show: showCustodian },
    { key: 'admin', name: str('ddo_admin_officer_name'), title: str('ddo_admin_officer_title'), sig: signatures['ddo-admin-officer'].previewDataUrl, show: showAdmin },
  ].filter((c) => c.show)

  return (
    <div onInput={sync} onChange={sync}>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">President — Name</label>
          <input type="text" name="ddo_president_name" defaultValue={str('ddo_president_name')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">President — Title</label>
          <input type="text" name="ddo_president_title" defaultValue={str('ddo_president_title')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Operations Manager — Name</label>
          <input type="text" name="ddo_ops_manager_name" defaultValue={str('ddo_ops_manager_name')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Operations Manager — Title</label>
          <input type="text" name="ddo_ops_manager_title" defaultValue={str('ddo_ops_manager_title')} className={fieldCls} />
        </div>
        <SignatureUploadField slot="ddo-president" label="President signature" value={signatures['ddo-president']} />
        <SignatureUploadField slot="ddo-ops-manager" label="Operations Manager signature" value={signatures['ddo-ops-manager']} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Firearms Custodian — Name</label>
          <input type="text" name="ddo_custodian_name" defaultValue={str('ddo_custodian_name')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Firearms Custodian — Title</label>
          <input type="text" name="ddo_custodian_title" defaultValue={str('ddo_custodian_title')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Admin Officer — Name</label>
          <input type="text" name="ddo_admin_officer_name" defaultValue={str('ddo_admin_officer_name')} className={fieldCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Admin Officer — Title</label>
          <input type="text" name="ddo_admin_officer_title" defaultValue={str('ddo_admin_officer_title')} className={fieldCls} />
        </div>
        <SignatureUploadField slot="ddo-custodian" label="Firearms Custodian signature" value={signatures['ddo-custodian']} />
        <SignatureUploadField slot="ddo-admin-officer" label="Admin Officer signature" value={signatures['ddo-admin-officer']} />
      </div>

      <div className="mt-3 rounded-md border border-gray-200 bg-gray-50 p-3">
        <p className="text-sm font-medium text-gray-700">Which additional signatories print</p>
        <p className="mt-0.5 mb-2 text-xs text-gray-500">
          Turn a block off to hide it on every DDO (print, PDF &amp; emailed copy) — applies
          immediately, including already-generated orders. The President and Operations
          Manager blocks always print.
        </p>
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap */}
            <input type="checkbox" id="ddo_show_custodian_signature" name="ddo_show_custodian_signature"
              defaultChecked={vals.ddo_show_custodian_signature !== false}
              className="h-4 w-4 rounded border-gray-300 text-blue-600" />
            <label htmlFor="ddo_show_custodian_signature" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>
              Show Firearms Custodian signature block
            </label>
          </div>
          <div className="flex items-center gap-2">
            {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap */}
            <input type="checkbox" id="ddo_show_admin_officer_signature" name="ddo_show_admin_officer_signature"
              defaultChecked={vals.ddo_show_admin_officer_signature !== false}
              className="h-4 w-4 rounded border-gray-300 text-blue-600" />
            <label htmlFor="ddo_show_admin_officer_signature" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>
              Show Admin Officer signature block
            </label>
          </div>
        </div>
      </div>

      {/* Live preview — mirrors the printed signatory row (components/ddo/DdoPage.tsx). */}
      <div className="mt-3 rounded-md border border-gray-200 bg-white p-4">
        <p className="mb-3 text-xs font-medium uppercase tracking-wide text-gray-400">
          Signatory row preview {cells.length < 4 && <span className="normal-case tracking-normal text-gray-400">— {4 - cells.length} block{4 - cells.length > 1 ? 's' : ''} hidden</span>}
        </p>
        <div className="grid grid-cols-2 gap-x-8 gap-y-6">
          {cells.map((c) => (
            <div key={c.key} className="text-center">
              <div className="flex h-9 items-end justify-center">
                {c.sig
                  ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={c.sig} alt="" className="max-h-9 max-w-[160px] object-contain"
                      onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }} />
                  )
                  : null}
              </div>
              <div className="mt-0.5 border-t border-gray-900 pt-0.5 text-sm font-bold text-gray-900">
                {c.name || ' '}
              </div>
              <div className="text-[11px] text-gray-600">{c.title || ' '}</div>
              <div className="text-[10px] text-gray-400">(Signature Over Printed Name)</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
