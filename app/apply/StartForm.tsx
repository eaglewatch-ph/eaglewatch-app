'use client'

// The two ways a phone gets a number: the sign-up form, and the room code alone for someone it already knows.

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import Script from 'next/script'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { fillCopy, type ApplyCopy } from '@/lib/applicants/copy'
import { parseRegister } from '@/lib/applicants/validate'
import {
  POSITION_KEYS,
  type ApplyError,
  type ApplyReply,
  type ApplyState,
  type RegisterField,
} from '@/lib/applicants/types'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { applyFetch } from './apply-fetch'

type TextKey = {
  [K in keyof ApplyCopy]: ApplyCopy[K] extends string ? K : never
}[keyof ApplyCopy]

const FIELD_TEXT: Record<RegisterField, TextKey> = {
  name: 'nameInvalid',
  cell: 'cellInvalid',
  position: 'positionRequired',
  adult: 'adultRequired',
  consent: 'consentRequired',
  code: 'codeInvalid',
}

const ERROR_TEXT: Record<ApplyError, TextKey> = {
  invalid: 'tryAgain',
  wrong_code: 'wrongCode',
  closed: 'closed',
  rate_limited: 'rateLimited',
  verification_failed: 'verificationFailed',
  no_session: 'noSession',
  try_again: 'tryAgain',
}

/** The sentence for an answer that gave no number; a lost answer (null) is "try again". */
function refusalText(reply: Extract<ApplyReply, { ok: false }> | null): TextKey {
  if (!reply) return 'tryAgain'
  if (reply.error === 'invalid' && reply.field) return FIELD_TEXT[reply.field]
  return ERROR_TEXT[reply.error] ?? 'tryAgain'
}

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js'
/** No check on screen after this long: the applicant is told, rather than left with a dead button. */
const CHECK_TIMEOUT_MS = 15_000

const LABEL = 'mb-1 block text-sm font-medium'
const CHOICE = 'flex min-h-[44px] items-center gap-3 rounded-md border px-3 py-2 text-sm'

function ErrorText({ children }: { children: string }) {
  return (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger-fg">
      {children}
    </p>
  )
}

/** The digits of the room code as typed. */
const codeDigits = (value: string) => value.replace(/\D/g, '').slice(0, 4)

function RoomCodeField({ copy, value, onChange }: { copy: ApplyCopy; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label htmlFor="apply-code" className={LABEL}>
        {copy.roomCode}
      </label>
      <Input
        id="apply-code"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(codeDigits(e.target.value))}
        aria-describedby="apply-code-help"
        className={`${TAP_ALWAYS} text-base tracking-widest md:text-base`}
      />
      <p id="apply-code-help" className="mt-1 text-xs text-muted-foreground">
        {copy.roomCodeHelp}
      </p>
    </div>
  )
}

export function StartForm({
  copy,
  turnstileSiteKey,
  notice,
  onDone,
  onCancel,
}: {
  copy: ApplyCopy
  turnstileSiteKey: string | null
  notice: string | null
  onDone: (state: ApplyState) => void
  /** Only when this phone already follows someone. */
  onCancel?: () => void
}) {
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [cell, setCell] = useState('')
  const [position, setPosition] = useState('')
  const [adult, setAdult] = useState<boolean | null>(null)
  const [consent, setConsent] = useState(false)
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<TextKey | null>(null)

  const sendingRef = useRef(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const widgetRef = useRef<string | null>(null)
  const tokenRef = useRef<string | null>(null)
  const [hasToken, setHasToken] = useState(false)
  const [checkFailed, setCheckFailed] = useState(false)
  /** Counts "Try again": each one gets its own 15 seconds. */
  const [attempt, setAttempt] = useState(0)

  const renderWidget = useCallback(() => {
    if (!turnstileSiteKey || !boxRef.current || !window.turnstile || widgetRef.current !== null) return
    setCheckFailed(false) // a slow script got there after all
    widgetRef.current = window.turnstile.render(boxRef.current, {
      sitekey: turnstileSiteKey,
      callback: (token: string) => {
        tokenRef.current = token
        setHasToken(true)
        setCheckFailed(false)
      },
      'error-callback': () => {
        tokenRef.current = null
        setHasToken(false)
        setCheckFailed(true)
      },
      'expired-callback': () => {
        tokenRef.current = null
        setHasToken(false)
      },
      theme: 'light',
    })
  }, [turnstileSiteKey])

  useEffect(() => {
    renderWidget()
  }, [renderWidget])

  /** A token is single-use: after a refusal the widget makes a new one. */
  function resetWidget() {
    tokenRef.current = null
    setHasToken(false)
    if (widgetRef.current !== null) {
      try {
        window.turnstile?.reset(widgetRef.current)
      } catch {
        // the widget is gone; the next mount renders a new one
      }
    }
  }

  const waitingForCheck = !!turnstileSiteKey && !hasToken

  useEffect(() => {
    if (!turnstileSiteKey) return
    // Only a check that never appeared: one on screen may just be waiting for the applicant.
    const timer = setTimeout(() => {
      if (widgetRef.current === null) setCheckFailed(true)
    }, CHECK_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [turnstileSiteKey, attempt])

  function retryCheck() {
    setCheckFailed(false)
    setAttempt((n) => n + 1)
    if (window.turnstile) {
      if (widgetRef.current === null) renderWidget()
      else resetWidget()
      return
    }
    // next/script remembers a failed address and never asks for it again, so this one is added by hand
    const script = document.createElement('script')
    script.src = TURNSTILE_SRC
    script.async = true
    script.onload = renderWidget
    script.onerror = () => setCheckFailed(true)
    document.body.appendChild(script)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (sendingRef.current || adult === false || (turnstileSiteKey && !tokenRef.current)) return
    const parsed = parseRegister({
      firstName,
      lastName,
      cell,
      position,
      adult,
      consent,
      code,
      turnstileToken: tokenRef.current,
    })
    if (!parsed.ok) {
      setError(FIELD_TEXT[parsed.field])
      return
    }
    sendingRef.current = true
    setSending(true)
    setError(null)
    const reply = await applyFetch<ApplyReply>('/api/public/apply/register', parsed.value)
    if (reply?.ok) return onDone(reply.state)
    sendingRef.current = false
    setSending(false)
    resetWidget()
    setError(refusalText(reply))
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4 rounded-lg border bg-card p-4">
      {turnstileSiteKey && (
        <Script
          src={TURNSTILE_SRC}
          strategy="afterInteractive"
          onReady={renderWidget}
          onError={() => setCheckFailed(true)}
        />
      )}
      {notice && <ErrorText>{notice}</ErrorText>}
      <div>
        <label htmlFor="apply-first" className={LABEL}>
          {copy.firstName}
        </label>
        <Input id="apply-first" autoComplete="given-name" maxLength={60} value={firstName}
          onChange={(e) => setFirstName(e.target.value)} className={TAP_ALWAYS} />
      </div>
      <div>
        <label htmlFor="apply-last" className={LABEL}>
          {copy.lastName}
        </label>
        <Input id="apply-last" autoComplete="family-name" maxLength={60} value={lastName}
          onChange={(e) => setLastName(e.target.value)} className={TAP_ALWAYS} />
      </div>
      <div>
        <label htmlFor="apply-cell" className={LABEL}>
          {copy.cell}
        </label>
        <Input id="apply-cell" type="tel" inputMode="tel" autoComplete="tel" value={cell}
          onChange={(e) => setCell(e.target.value)} className={TAP_ALWAYS} />
      </div>
      <div>
        <label htmlFor="apply-position" className={LABEL}>
          {copy.position}
        </label>
        <select id="apply-position" value={position} onChange={(e) => setPosition(e.target.value)}
          className={`w-full rounded-md border border-input bg-background px-3 text-base ${TAP_SELECT_ALWAYS}`}>
          <option value="">{copy.positionRequired}</option>
          {POSITION_KEYS.map((key) => (
            <option key={key} value={key}>
              {copy.positions[key]}
            </option>
          ))}
        </select>
      </div>
      <fieldset>
        <legend className={LABEL}>{copy.adultQuestion}</legend>
        <div className="grid grid-cols-2 gap-2">
          {[true, false].map((value) => (
            <label key={String(value)} className={CHOICE}>
              {/* tap-ok: the 44px label around it is the target */}
              <input type="radio" name="apply-adult" className="size-5 shrink-0" checked={adult === value}
                onChange={() => setAdult(value)} />
              {value ? copy.yes : copy.no}
            </label>
          ))}
        </div>
      </fieldset>
      {adult === false && <ErrorText>{copy.notAdult}</ErrorText>}
      <label className={CHOICE}>
        {/* tap-ok: the 44px label around it is the target */}
        <input type="checkbox" className="size-5 shrink-0" checked={consent}
          onChange={(e) => setConsent(e.target.checked)} />
        <span>{copy.consent}</span>
      </label>
      <RoomCodeField copy={copy} value={code} onChange={setCode} />
      {turnstileSiteKey && (
        <div className="flex justify-center">
          <div ref={boxRef} />
        </div>
      )}
      {waitingForCheck && checkFailed && (
        <div className="space-y-2">
          <ErrorText>{copy.checkNotLoaded}</ErrorText>
          <Button type="button" variant="outline" onClick={retryCheck} className={`w-full ${TAP_ALWAYS}`}>
            {copy.checkAgain}
          </Button>
        </div>
      )}
      {error && <ErrorText>{copy[error]}</ErrorText>}
      <Button type="submit" disabled={sending || waitingForCheck || adult === false} className={`w-full text-base ${TAP_ALWAYS}`}>
        {sending ? copy.sending : copy.getNumber}
      </Button>
      {onCancel && (
        <Button type="button" variant="outline" disabled={sending} onClick={onCancel} className={`w-full ${TAP_ALWAYS}`}>
          {copy.cancel}
        </Button>
      )}
    </form>
  )
}

export function ReturnForm({
  copy,
  firstName,
  onDone,
  onNoSession,
  onSwitch,
}: {
  copy: ApplyCopy
  firstName: string
  onDone: (state: ApplyState) => void
  /** The server no longer knows this phone: it signs up again. */
  onNoSession: () => void
  onSwitch: () => void
}) {
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<TextKey | null>(null)
  const sendingRef = useRef(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (sendingRef.current) return
    if (code.length !== 4) return setError('codeInvalid')
    sendingRef.current = true
    setSending(true)
    setError(null)
    const reply = await applyFetch<ApplyReply>('/api/public/apply/number', { code })
    if (reply?.ok) return onDone(reply.state)
    if (reply?.error === 'no_session') return onNoSession()
    sendingRef.current = false
    setSending(false)
    setError(refusalText(reply))
  }

  return (
    <div className="space-y-4 rounded-lg border bg-card p-4">
      <p className="break-words text-lg font-semibold">{fillCopy(copy.welcomeBack, { name: firstName })}</p>
      <form onSubmit={submit} noValidate className="space-y-4">
        <RoomCodeField copy={copy} value={code} onChange={setCode} />
        {error && <ErrorText>{copy[error]}</ErrorText>}
        <Button type="submit" disabled={sending} className={`h-auto w-full py-2 text-base whitespace-normal ${TAP_ALWAYS}`}>
          {sending ? copy.sending : copy.getTodayNumber}
        </Button>
      </form>
      <Button type="button" variant="link" disabled={sending} onClick={onSwitch}
        className={`h-auto w-full break-words whitespace-normal text-link ${TAP_ALWAYS}`}>
        {fillCopy(copy.otherPerson, { name: firstName })}
      </Button>
    </div>
  )
}
