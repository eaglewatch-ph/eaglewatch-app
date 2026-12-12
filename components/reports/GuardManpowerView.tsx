// components/reports/GuardManpowerView.tsx
//
// The guard's READ-ONLY, names-only Manpower: one block per client, then per SA, then per store group, then per
// store, in the same 390px phone card layout the SA pages use on mobile. A server component with no client islands
// and no write controls at all (no slot / temp-out / duty editors, drift tools, IDOF match, history, group move or
// undo); it renders from the plain view model of lib/guard-manpower/load.ts, which carries no phone number.
import type {
  GuardManpowerBranch, GuardManpowerClient, GuardManpowerData, GuardManpowerShift, GuardManpowerSlot,
} from '@/lib/guard-manpower/load'
import { PhtDate } from '@/components/datetime/PhtDate'
import { guardNameLabel } from '@/lib/manpower/guard-name'

function StatCard({ label, value, color }: { label: string; value: string | number; color: string }) {
  return (
    <div className={`rounded-xl border p-3 ${color}`}>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </div>
  )
}

function SlotTile({ slot }: { slot: GuardManpowerSlot }) {
  return (
    <div className={`rounded-lg border px-2 py-1.5 text-xs text-center min-h-[2.25rem] flex items-center justify-center ${
      slot.isMe ? 'border-blue-300 bg-blue-50 text-blue-900 font-semibold'
      : slot.filled ? 'border-gray-200 bg-white text-gray-800'
      : 'border-dashed border-gray-300 bg-gray-50 text-gray-400'}`}>
      {slot.filled ? guardNameLabel(slot.name) : 'Vacant'}
      {slot.isMe && <span className="ml-1 text-[10px] uppercase tracking-wide text-blue-700">You</span>}
    </div>
  )
}

function ShiftLine({ label, shift }: { label: string; shift: GuardManpowerShift | null }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="font-medium text-gray-500 w-7">{label}</span>
      <span className={`font-mono ${shift ? 'text-gray-800' : 'text-gray-400'}`}>{shift ? shift.label : '—'}</span>
      {shift && <span className="ml-auto text-gray-400">{shift.hours}</span>}
    </div>
  )
}

function BranchCard({ branch, showNs }: { branch: GuardManpowerBranch; showNs: boolean }) {
  const vacant = branch.required - branch.filled
  return (
    <div id={`store-${branch.id}`} className={`bg-white rounded-xl border shadow-sm overflow-hidden ${branch.isOwnStore ? 'border-blue-300' : 'border-gray-200'}`}>
      <div className="px-3 py-2.5 border-b border-gray-100 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold text-gray-900 text-sm truncate">{branch.name}</p>
          <div className="mt-0.5 flex flex-wrap gap-1">
            {branch.isOwnStore && (
              <span className="text-[10px] font-semibold uppercase tracking-wide bg-blue-100 text-blue-800 rounded-full px-1.5 py-0.5">Your store</span>
            )}
            {branch.singlePost && (
              <span className="text-[10px] font-semibold uppercase tracking-wide bg-gray-100 text-gray-700 rounded-full px-1.5 py-0.5">Single post</span>
            )}
          </div>
        </div>
        {branch.required > 0 && (
          <span className={`shrink-0 text-xs font-bold px-1.5 py-0.5 rounded-full ${vacant > 0 ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
            {branch.filled}/{branch.required}
          </span>
        )}
      </div>
      <div className={`px-3 py-2 grid ${showNs ? 'grid-cols-2' : 'grid-cols-1'} gap-x-4 gap-y-1 text-xs border-b border-gray-100`}>
        <ShiftLine label="DS" shift={branch.ds} />
        {showNs && <ShiftLine label="NS" shift={branch.ns} />}
      </div>
      <div className="p-2 grid grid-cols-2 gap-1.5">
        {branch.slots.map((s) => (
          <div key={s.slot} className="space-y-0.5">
            <p className="text-xs text-gray-400 font-medium text-center">Slot {s.slot}</p>
            <SlotTile slot={s} />
          </div>
        ))}
      </div>
      {branch.augment && (
        <div className="px-2 pb-2 space-y-0.5">
          <p className="text-xs text-gray-400 font-medium text-center">Augment</p>
          <SlotTile slot={branch.augment} />
        </div>
      )}
    </div>
  )
}

function ClientBlock({ data }: { data: GuardManpowerClient }) {
  const showNs = data.client !== 'Planet Sports'
  const { stats } = data
  const empty = data.sas.length === 0
  return (
    <section aria-label={`${data.label} manpower`} className="space-y-4">
      <h2 className="text-base font-bold text-gray-900">{data.label}</h2>
      <div className="grid grid-cols-2 gap-3">
        <StatCard label="Total Branches" value={stats.totalBranches} color="bg-blue-50 border-blue-200 text-blue-900" />
        <StatCard label="Total Required Guards" value={stats.totalRequired} color="bg-green-50 border-green-200 text-green-900" />
        <StatCard label="Total Lacking" value={stats.vacancies} color={stats.vacancies > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
        <StatCard label="Temporary Out" value={stats.tempOut} color={stats.tempOut > 0 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
      </div>

      {empty && <p className="text-center text-sm text-gray-400 py-6">No branches need guards today.</p>}

      {data.sas.map((sa) => {
        const branchCount = sa.buckets.reduce((n, b) => n + b.branches.length, 0)
        return (
        <div key={sa.saKey} className="space-y-2">
          <div className="flex items-center gap-2 py-1">
            <div className="w-1 h-5 rounded-full bg-blue-600" />
            <h3 className="text-sm font-bold text-gray-800">{sa.saLabel}</h3>
            <span className="text-xs text-gray-400">
              {branchCount} branch{branchCount === 1 ? '' : 'es'}
            </span>
          </div>
          <div className="space-y-3">
            {sa.buckets.map((bucket) => (
              <div key={bucket.key} className="space-y-2">
                <div className="rounded-lg px-3 py-2 flex items-center justify-between gap-2" style={{ backgroundColor: '#1D4ED8' }}>
                  <span className="text-xs font-bold text-white uppercase tracking-widest">{bucket.label}</span>
                  {bucket.reliever.filled ? (
                    <span className={`text-xs font-semibold border rounded-full px-2 py-0.5 ${bucket.reliever.isMe ? 'bg-white text-blue-800 border-white' : 'bg-green-500/20 text-green-100 border-green-400/30'}`}>
                      Reliever: {guardNameLabel(bucket.reliever.name)}
                    </span>
                  ) : (
                    <span className="text-xs font-semibold bg-red-500/25 text-red-100 border border-red-400/30 rounded-full px-2 py-0.5">Reliever: Vacant</span>
                  )}
                </div>
                {bucket.branches.map((b) => <BranchCard key={b.id} branch={b} showNs={showNs} />)}
              </div>
            ))}
          </div>
        </div>
        )
      })}

      <div className="space-y-2">
        <h3 className="text-sm font-bold text-gray-800">Temporary out guards</h3>
        {data.tempOuts.length === 0 ? (
          <p className="text-sm text-gray-400">No temporary out guards.</p>
        ) : (
          <ul className="space-y-2">
            {data.tempOuts.map((t) => (
              <li key={t.id} className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
                <p className="font-semibold text-amber-900">{guardNameLabel(t.guardName)}</p>
                <p className="text-xs text-amber-800">{t.branchName ?? '—'}</p>
                {(t.startDate || t.endDate) && (
                  <p className="text-xs text-gray-600 mt-0.5">
                    {t.startDate ? <PhtDate ymd={t.startDate} /> : '—'} to {t.endDate ? <PhtDate ymd={t.endDate} /> : 'open'}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

export default function GuardManpowerView({ data }: { data: GuardManpowerData }) {
  if (!data.hasAssignment) {
    return (
      <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
        <p className="text-sm font-medium text-gray-700">You&apos;re not assigned to a store yet</p>
        <p className="mt-1 text-sm text-gray-400">Once you are placed at a store, your Security Assistant&apos;s manpower will show here.</p>
      </div>
    )
  }
  if (data.clients.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
        <p className="text-sm font-medium text-gray-700">No manpower view for your store yet</p>
        <p className="mt-1 text-sm text-gray-400">Manpower is available for McDonald&apos;s and Planet Sports stores.</p>
      </div>
    )
  }
  return (
    <div className="space-y-8">
      {data.groupsUnavailable && (
        <p role="status" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
          Group data is unavailable right now — showing only your own store.
        </p>
      )}
      {data.clients.map((c) => <ClientBlock key={c.client} data={c} />)}
    </div>
  )
}
