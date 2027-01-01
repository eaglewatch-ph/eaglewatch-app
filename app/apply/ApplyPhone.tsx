'use client'

// The applicant's page: the start form, "welcome back", or the place in line, and the poll that keeps it true.

import { useEffect, useState } from 'react'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { COPY } from '@/lib/applicants/copy'
import type { ApplyReply, ApplyState } from '@/lib/applicants/types'
import { readStorage, writeStorage } from '@/lib/safe-storage'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { applyFetch } from './apply-fetch'
import { InLine } from './InLine'
import { ReturnForm, StartForm } from './StartForm'

type Lang = keyof typeof COPY
/**
 * notRemembered: the number on screen is kept, but this phone sends no cookie, so its place in line cannot be read.
 * The value is the queue day the number belongs to.
 */
type Shown = ApplyState & { notRemembered?: string }

const LANG_KEY = 'ewi-apply-lang'
const LANGUAGES = [
  { value: 'en', label: COPY.en.languageName },
  { value: 'fil', label: COPY.fil.languageName },
] as const

export default function ApplyPhone({
  initialState,
  turnstileSiteKey,
}: {
  /** null: the server could not read the phone's place; never treated as "no number". */
  initialState: ApplyState | null
  turnstileSiteKey: string | null
}) {
  const [lang, setLang] = useState<Lang>('en')
  const [state, setState] = useState<Shown | null>(initialState)
  const [switching, setSwitching] = useState(false)
  const [offline, setOffline] = useState(false)
  const [lostSession, setLostSession] = useState(false)
  const copy = COPY[lang]

  useEffect(() => {
    if (readStorage(LANG_KEY) === 'fil') setLang('fil')
  }, [])

  function chooseLang(next: Lang) {
    setLang(next)
    writeStorage(LANG_KEY, next)
  }

  const polling = !switching && (state === null || state.kind === 'in_line')
  useEffect(() => {
    if (!polling) return
    // false once this poll is stopped: an answer still on its way (for the previous person) changes nothing
    let live = true
    const stop = startBackoffPoll({
      baseMs: 10_000,
      immediate: true,
      run: async () => {
        const reply = await applyFetch<ApplyReply>('/api/public/apply/state')
        if (!live) return
        if (!reply?.ok) {
          setOffline(true)
          throw new Error('apply state unavailable')
        }
        setOffline(false)
        const next = reply.state
        setState((shown) => {
          if (next.kind !== 'none' || !next.noCookie || shown?.kind !== 'in_line') return next
          // A phone that blocks cookies keeps its number. The first such answer dates it; one from another day drops it.
          if (shown.notRemembered && shown.notRemembered !== next.day) return next
          return { ...shown, notRemembered: next.day }
        })
      },
    })
    return () => {
      live = false
      stop()
      setOffline(false)
    }
  }, [polling])

  function show(next: ApplyState) {
    setState(next)
    setSwitching(false)
    setLostSession(false)
  }

  const startForm = switching || state?.kind === 'none'
  const notRemembered = state?.kind === 'in_line' && !!state.notRemembered
  // the full-screen call covers the notice up here, so it says it itself
  const called = state?.kind === 'in_line' && state.line === 'called' && !notRemembered && !startForm

  return (
    <main lang={lang} className="min-h-dvh bg-background px-4 py-6">
      <div className="mx-auto w-full max-w-md space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="min-w-0 text-xl font-semibold break-words">{copy.title}</h1>
          <SegmentedToggle label={copy.language} options={LANGUAGES} value={lang} onChange={chooseLang} />
        </header>
        {(offline || state === null) && !called && !notRemembered && (
          <p role="status" className="rounded-md bg-warning-bg p-3 text-sm text-warning-fg">
            {copy.connectionLost}
          </p>
        )}
        {startForm ? (
          <StartForm
            copy={copy}
            turnstileSiteKey={turnstileSiteKey}
            notice={lostSession ? copy.noSession : null}
            onDone={show}
            onCancel={switching ? () => setSwitching(false) : undefined}
          />
        ) : state?.kind === 'welcome_back' ? (
          <ReturnForm
            copy={copy}
            firstName={state.firstName}
            onDone={show}
            onNoSession={() => {
              setLostSession(true)
              setState({ kind: 'none' })
            }}
            onSwitch={() => setSwitching(true)}
          />
        ) : state?.kind === 'in_line' ? (
          <InLine
            state={state}
            copy={copy}
            offline={offline}
            notRemembered={notRemembered}
            onSwitch={() => setSwitching(true)}
          />
        ) : null}
      </div>
    </main>
  )
}
