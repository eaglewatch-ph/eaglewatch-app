'use client'

import Image from 'next/image'
import PhotoLightbox from '@/components/PhotoLightbox'
import ClientLogo from '@/components/clients/ClientLogo'
import type { PublicUir } from '@/lib/uir/public-share'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

function Field({ label, value }: { label: string; value: string | null }) {
  if (!value) return null
  return (
    <div className="py-1.5">
      <dt className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap text-sm text-zinc-800">{value}</dd>
    </div>
  )
}

function fmt(ts: string | null): string | null {
  if (!ts) return null
  return formatPhtDateTime(new Date(ts), 'medium')
}

export function SharedUirView({ uir, photoUrls }: { uir: PublicUir; photoUrls: string[] }) {
  const mapHref =
    uir.latitude != null && uir.longitude != null
      ? `https://www.google.com/maps?q=${uir.latitude},${uir.longitude}`
      : null
  return (
    <main className="mx-auto max-w-2xl p-5 sm:p-8">
      <header className="flex items-center gap-3 border-b border-zinc-200 pb-4">
        <Image src="/logo.png" alt="Eagle Watch" width={44} height={44} />
        <div>
          <p className="text-sm font-bold text-zinc-900">Eagle Watch Security Services</p>
          <p className="text-xs text-zinc-500">Unusual Incident Report{uir.uir_ref ? ` · ${uir.uir_ref}` : ''}</p>
        </div>
        {uir.client_logo_url && (
          <>
            <span className="text-xs text-zinc-300 select-none">·</span>
            <div className="flex flex-col items-center gap-0.5">
              <ClientLogo
                name={uir.client_name ?? ''}
                logoUrl={uir.client_logo_url}
                size={44}
              />
              {uir.client_name && (
                <p className="text-[10px] text-zinc-400 text-center leading-tight">
                  Prepared for {uir.client_name}
                </p>
              )}
            </div>
          </>
        )}
      </header>

      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">Incident details</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Type" value={uir.incident_type} />
          <Field label="Risk" value={uir.risk_category ? uir.risk_category[0].toUpperCase() + uir.risk_category.slice(1) : null} />
          <Field label="Location" value={uir.location_name} />
          <Field label="Guard" value={uir.guard_name} />
          <Field label="Incident date" value={fmt(uir.incident_date)} />
          <Field label="Submitted" value={fmt(uir.created_at)} />
        </dl>
      </section>

      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">What happened (5W + H)</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Who" value={uir.who_text} />
          <Field label="What" value={uir.what_text} />
          <Field label="When" value={uir.when_text} />
          <Field label="Where" value={uir.where_text} />
          <Field label="Why" value={uir.why_text} />
          <Field label="How" value={uir.how_text} />
        </dl>
      </section>

      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">Response</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Actions taken" value={uir.actions_taken} />
          <Field label="Agency notified" value={uir.agency_notified == null ? null : uir.agency_notified ? 'Yes' : 'No'} />
          {mapHref && (
            <div className="py-1.5">
              <dt className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Location (GPS)</dt>
              <dd className="mt-0.5 text-sm">
                <a className="text-blue-600 underline" href={mapHref} target="_blank" rel="noopener noreferrer">
                  View on map ({uir.latitude}, {uir.longitude})
                </a>
              </dd>
            </div>
          )}
        </dl>
      </section>

      {photoUrls.length > 0 && (
        <section className="mt-4">
          <h2 className="text-sm font-bold text-zinc-900">Photos</h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {photoUrls.map((url, i) => (
              <PhotoLightbox key={i} src={url} alt={`Photo ${i + 1}`} className="w-22">
                <Image src={url} alt={`Photo ${i + 1}`} width={88} height={88} unoptimized className="rounded object-cover" />
              </PhotoLightbox>
            ))}
          </div>
        </section>
      )}

      <footer className="mt-8 border-t border-zinc-200 pt-4 text-center text-xs text-zinc-400">
        Shared securely by Eagle Watch Security Services. This is a read-only summary.
      </footer>
    </main>
  )
}
