// Client component — uses the browser Geolocation API.
// Writes lat/lng into hidden form inputs so the server action can read them.
// Must be used inside a <form>.
'use client'

import { useState, useEffect, useRef } from 'react'
import { useIsSuperAdmin } from '@/lib/use-is-super-admin'
import { useGuardLang, writeGuardLang, type GuardLang } from '@/lib/guard-lang'
import { TAP_MD } from '@/lib/ui/tap-target'

export type CapturedCoords = { lat: number; lng: number; accuracy: number | null }

interface LocationCaptureProps {
  required?: boolean
  autoCapture?: boolean
  /** Notify the parent form when a fix lands (or is cleared by a recapture).
   *  The hidden inputs remain the submission path — this is purely so a form
   *  can REACT to the position, e.g. warn that the picked store is 40 km away.
   *  Optional: callers that don't pass it behave exactly as before. */
  onCoordsChange?: (coords: CapturedCoords | null) => void
}

type ErrorKind = 'permission' | 'unavailable' | 'timeout' | 'unsupported'

// Guard-facing copy is offered in English and Taglish (toggle in the error
// state, remembered per device via lib/guard-lang — other guard-facing
// components read the same preference). Phone-UI words — Settings, Location,
// Permissions, "Allow only while using the app", … — stay in English inside
// the Taglish sentences, because that's what the phone itself displays.
type Lang = GuardLang

const ERROR_COPY: Record<Lang, Record<ErrorKind, { required: string; optional: string }>> = {
  en: {
    permission: {
      required: 'Location permission denied — enable it in your browser address-bar / site settings, then tap Try again',
      optional: 'Location permission denied',
    },
    unavailable: {
      required: 'Location unavailable — turn on your device’s GPS / location services and tap Try again',
      optional: 'Location unavailable',
    },
    timeout: {
      required: 'GPS timed out — move closer to a window or try again with location-services on',
      optional: 'GPS timed out — try again',
    },
    unsupported: {
      required: 'This browser does not support GPS',
      optional: 'GPS not supported',
    },
  },
  tl: {
    permission: {
      required: 'Hindi pinayagan ang location — i-allow ito sa address-bar / site settings ng browser, tapos i-tap ang Try again',
      optional: 'Hindi pinayagan ang location',
    },
    unavailable: {
      required: 'Hindi makuha ang location — i-on ang GPS / location services ng phone, tapos i-tap ang Try again',
      optional: 'Hindi makuha ang location',
    },
    timeout: {
      required: 'Nag-timeout ang GPS — lumapit sa bintana o subukan ulit habang naka-on ang location services',
      optional: 'Nag-timeout ang GPS — subukan ulit',
    },
    unsupported: {
      required: 'Hindi supported ang GPS sa browser na ito',
      optional: 'Hindi supported ang GPS',
    },
  },
}

// Everything else the error state says, per language. `inAppMid`/`inAppEnd`
// sandwich the bolded “Open in browser” so the JSX can keep the emphasis.
const UI_COPY: Record<Lang, {
  howToFix: string
  langToggle: string
  onAndroid: string
  onIphone: string
  stillStuck: string
  inAppNamed: (app: string) => string
  inAppGeneric: string
  inAppMid: string
  inAppEnd: string
  hintLead: string
  hintEnd: string
  captureBtn: string
  gettingLocation: string
  captured: string
  recapture: string
}> = {
  en: {
    howToFix: 'How to fix',
    langToggle: 'Taglish',
    captureBtn: 'Capture Location',
    gettingLocation: 'Getting your location…',
    captured: 'Location captured',
    recapture: 'Recapture',
    onAndroid: 'On Android',
    onIphone: 'On iPhone',
    stillStuck: 'Still stuck? Restart the phone, or send a photo of this screen to your supervisor.',
    inAppNamed: (app) => `It looks like this page is open inside the ${app} app’s browser`,
    inAppGeneric: 'It looks like this page is open inside another app’s built-in browser',
    inAppMid: ' — GPS and the camera often don’t work there. Tap the ⋮ or ⋯ menu and choose ',
    inAppEnd: ' (Chrome / Safari), then tap Try again.',
    hintLead: 'Opened this from Messenger / Viber? Tap the ⋮ menu and choose ',
    hintEnd: ', then tap Try again.',
  },
  tl: {
    howToFix: 'Paano ayusin',
    langToggle: 'English',
    captureBtn: 'Kunin ang Location',
    gettingLocation: 'Kinukuha ang location mo…',
    captured: 'Nakuha na ang location',
    recapture: 'Kunin ulit',
    onAndroid: 'Sa Android',
    onIphone: 'Sa iPhone',
    stillStuck: 'Ayaw pa rin? I-restart ang phone, o magpadala ng photo ng screen na ito sa supervisor mo.',
    inAppNamed: (app) => `Mukhang naka-open ang page na ito sa loob ng ${app} app browser`,
    inAppGeneric: 'Mukhang naka-open ang page na ito sa loob ng browser ng ibang app',
    inAppMid: ' — madalas hindi gumagana ang GPS at camera dito. I-tap ang ⋮ o ⋯ menu at piliin ang ',
    inAppEnd: ' (Chrome / Safari), tapos i-tap ang Try again.',
    hintLead: 'Galing ka ba sa Messenger / Viber? I-tap ang ⋮ menu at piliin ang ',
    hintEnd: ', tapos i-tap ang Try again.',
  },
}

type Platform = 'android' | 'ios' | 'other'

// In-app browsers (Messenger, Viber, …) routinely break geolocation AND the
// camera even when the phone itself is fine — and the guard can't tell they're
// not in "real" Chrome/Safari. Detect the common ones so the error state can
// say so directly instead of sending them through GPS-settings steps that
// won't help.
function detectEnv(): { platform: Platform; inApp: string | null } {
  const ua = navigator.userAgent || ''
  const platform: Platform =
    /Android/i.test(ua) ? 'android'
    : /iPhone|iPad|iPod/i.test(ua) ? 'ios'
    : 'other'

  let inApp: string | null = null
  if (/FB_IAB|FBAN|FBAV/i.test(ua)) inApp = /Orca|Messenger/i.test(ua) ? 'Messenger' : 'Facebook'
  else if (/Instagram/i.test(ua)) inApp = 'Instagram'
  else if (/Viber/i.test(ua)) inApp = 'Viber'
  else if (/\bLine\//i.test(ua)) inApp = 'LINE'
  else if (/TikTok|musical_ly|Bytedance/i.test(ua)) inApp = 'TikTok'
  // Generic Android WebView marker (Gmail, SMS apps, QR scanners, …).
  else if (platform === 'android' && /; wv\)/.test(ua)) inApp = 'another app'
  // iOS in-app webviews drop the Safari/ token real browsers all carry.
  else if (platform === 'ios' && /Mobile\//.test(ua) && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua)) inApp = 'another app'
  return { platform, inApp }
}

// Step-by-step fix instructions shown by the "How to fix" toggle, per error
// kind, platform, and language. 'other' (desktop / unknown UA) shows both
// platform groups.
const HELP_STEPS: Record<Lang, Record<'android' | 'ios', Record<ErrorKind, string[]>>> = {
  en: {
    android: {
      unavailable: [
        'Swipe down from the top of the screen and make sure the Location (GPS) tile is ON.',
        'Go to Settings → Location and turn on “Google Location Accuracy” (sometimes under Location Services).',
        'Go to Settings → Apps → Chrome → Permissions → Location → “Allow only while using the app”. Allow Camera there too — it fixes the photo step.',
        'Turn off Battery Saver if it’s on — some phones switch off GPS to save power.',
        'Come back here and tap “Try again”. Standing near a window or going outside helps.',
      ],
      timeout: [
        'Make sure Location (GPS) is ON in your quick settings (swipe down from the top).',
        'Move near a window or step outside — GPS is weak deep indoors.',
        'Turn off Battery Saver if it’s on, then tap “Try again”.',
      ],
      permission: [
        'Tap the icon on the left of the web address (a lock or sliders) → Permissions → Location → Allow.',
        'If Location isn’t listed there: tap ⋮ → Settings → Site settings → Location → find this site → Allow.',
        'Also check Settings → Apps → Chrome → Permissions → Location → “Allow only while using the app”.',
        'Come back here and tap “Try again”.',
      ],
      unsupported: [
        'Open this page in the Chrome app (not inside another app), then try again.',
      ],
    },
    ios: {
      unavailable: [
        'Go to Settings → Privacy & Security → Location Services and turn it ON.',
        'In that same list, find Safari Websites (or Chrome) and choose “While Using the App”.',
        'Turn off Low Power Mode if it’s on (Settings → Battery).',
        'Come back here and tap “Try again”. Standing near a window or going outside helps.',
      ],
      timeout: [
        'Make sure Location Services is ON (Settings → Privacy & Security → Location Services).',
        'Move near a window or step outside — GPS is weak deep indoors.',
        'Turn off Low Power Mode if it’s on, then tap “Try again”.',
      ],
      permission: [
        'In Safari, tap “AA” (left of the address bar) → Website Settings → Location → Allow.',
        'Or go to Settings → Privacy & Security → Location Services → Safari Websites → “While Using the App”.',
        'Come back here and tap “Try again”.',
      ],
      unsupported: [
        'Open this page in the Safari app (not inside another app), then try again.',
      ],
    },
  },
  tl: {
    android: {
      unavailable: [
        'Mag-swipe pababa mula sa taas ng screen at siguraduhing naka-ON ang Location (GPS) tile.',
        'Pumunta sa Settings → Location at i-on ang “Google Location Accuracy” (minsan nasa ilalim ng Location Services).',
        'Pumunta sa Settings → Apps → Chrome → Permissions → Location → “Allow only while using the app”. I-allow din ang Camera doon — maaayos din nito ang pag-photo.',
        'I-off ang Battery Saver kung naka-on — may mga phone na pinapatay ang GPS para makatipid ng battery.',
        'Bumalik dito at i-tap ang “Try again”. Mas maganda kung malapit sa bintana o nasa labas.',
      ],
      timeout: [
        'Siguraduhing naka-ON ang Location (GPS) sa quick settings (mag-swipe pababa mula sa taas).',
        'Lumapit sa bintana o lumabas sandali — mahina ang GPS sa loob ng building.',
        'I-off ang Battery Saver kung naka-on, tapos i-tap ang “Try again”.',
      ],
      permission: [
        'I-tap ang icon sa kaliwa ng web address (lock o sliders) → Permissions → Location → Allow.',
        'Kung wala ang Location doon: i-tap ang ⋮ → Settings → Site settings → Location → hanapin ang site na ito → Allow.',
        'I-check din ang Settings → Apps → Chrome → Permissions → Location → “Allow only while using the app”.',
        'Bumalik dito at i-tap ang “Try again”.',
      ],
      unsupported: [
        'Buksan ang page na ito sa Chrome app (hindi sa loob ng ibang app), tapos subukan ulit.',
      ],
    },
    ios: {
      unavailable: [
        'Pumunta sa Settings → Privacy & Security → Location Services at i-ON ito.',
        'Sa listahan ding iyon, hanapin ang Safari Websites (o Chrome) at piliin ang “While Using the App”.',
        'I-off ang Low Power Mode kung naka-on (Settings → Battery).',
        'Bumalik dito at i-tap ang “Try again”. Mas maganda kung malapit sa bintana o nasa labas.',
      ],
      timeout: [
        'Siguraduhing naka-ON ang Location Services (Settings → Privacy & Security → Location Services).',
        'Lumapit sa bintana o lumabas sandali — mahina ang GPS sa loob ng building.',
        'I-off ang Low Power Mode kung naka-on, tapos i-tap ang “Try again”.',
      ],
      permission: [
        'Sa Safari, i-tap ang “AA” (kaliwa ng address bar) → Website Settings → Location → Allow.',
        'O pumunta sa Settings → Privacy & Security → Location Services → Safari Websites → “While Using the App”.',
        'Bumalik dito at i-tap ang “Try again”.',
      ],
      unsupported: [
        'Buksan ang page na ito sa Safari app (hindi sa loob ng ibang app), tapos subukan ulit.',
      ],
    },
  },
}

function helpStepGroups(kind: ErrorKind, platform: Platform, lang: Lang): { heading: string | null; steps: string[] }[] {
  const steps = HELP_STEPS[lang]
  if (platform === 'android') return [{ heading: null, steps: steps.android[kind] }]
  if (platform === 'ios') return [{ heading: null, steps: steps.ios[kind] }]
  return [
    { heading: UI_COPY[lang].onAndroid, steps: steps.android[kind] },
    { heading: UI_COPY[lang].onIphone, steps: steps.ios[kind] },
  ]
}

export default function LocationCapture({
  required: requiredProp = false,
  autoCapture = true,
  onCoordsChange,
}: LocationCaptureProps) {
  const [state, setState] = useState<'idle' | 'loading' | 'captured' | 'error'>('idle')
  const [coords, setCoords] = useState<{ lat: number; lng: number; accuracy: number | null } | null>(null)
  const [errorKind, setErrorKind] = useState<ErrorKind>('unavailable')
  const [showHelp, setShowHelp] = useState(false)
  // Detected in an effect (not at render) so SSR and the first client render agree.
  const [env, setEnv] = useState<{ platform: Platform; inApp: string | null }>({ platform: 'other', inApp: null })
  useEffect(() => { setEnv(detectEnv()) }, [])
  // Shared guard-facing language preference (lib/guard-lang) — the toggle
  // here also switches the camera fallback link, upload states, etc.
  const lang = useGuardLang()
  const toggleLang = () => writeGuardLang(lang === 'en' ? 'tl' : 'en')
  const isSuperAdmin = useIsSuperAdmin()
  // Super Admin always treats GPS as optional — Chrome on the admin's
  // desktop frequently fails to deliver coords even with permission granted,
  // and the admin shouldn't be blocked from filing test reports over it.
  const required = requiredProp && !isSuperAdmin

  function capture() {
    if (!navigator.geolocation) {
      setErrorKind('unsupported')
      setState('error')
      return
    }
    setState('loading')

    // Two-pass strategy: try high-accuracy first (true GPS, slower), and on
    // POSITION_UNAVAILABLE / TIMEOUT fall back to coarse Wi-Fi / IP geolocation.
    // Indoors, on desktops without GPS chips, the high-accuracy attempt very
    // often times out even though the browser DOES have permission — the
    // coarse fallback succeeds in those cases.
    const onSuccess = (pos: GeolocationPosition) => {
      const { latitude, longitude, accuracy } = pos.coords
      setCoords({ lat: latitude, lng: longitude, accuracy: Number.isFinite(accuracy) ? accuracy : null })
      setState('captured')
    }

    const tryCoarse = () => {
      navigator.geolocation.getCurrentPosition(
        onSuccess,
        (err) => {
          if (err.code === 1 /* PERMISSION_DENIED */) setErrorKind('permission')
          else if (err.code === 2 /* POSITION_UNAVAILABLE */) setErrorKind('unavailable')
          else if (err.code === 3 /* TIMEOUT */) setErrorKind('timeout')
          else setErrorKind('unavailable')
          setState('error')
        },
        { enableHighAccuracy: false, timeout: 30000, maximumAge: 60000 },
      )
    }

    navigator.geolocation.getCurrentPosition(
      onSuccess,
      (err) => {
        // Permission denied is fatal — fallback won't help.
        if (err.code === 1 /* PERMISSION_DENIED */) {
          setErrorKind('permission')
          setState('error')
          return
        }
        // Otherwise (TIMEOUT or POSITION_UNAVAILABLE) try coarse mode.
        tryCoarse()
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    )
  }

  useEffect(() => {
    if (autoCapture) capture()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCapture])

  // Lift the fix to the parent. Held in a ref so an inline arrow callback (the
  // normal way a parent passes this) doesn't re-fire the effect on every render
  // and loop. Keyed on the coordinate values, not the object identity, so a
  // recapture that returns the same position is a no-op.
  const onCoordsChangeRef = useRef(onCoordsChange)
  useEffect(() => { onCoordsChangeRef.current = onCoordsChange })
  useEffect(() => {
    onCoordsChangeRef.current?.(coords)
  }, [coords?.lat, coords?.lng, coords?.accuracy]) // eslint-disable-line react-hooks/exhaustive-deps

  const errorMessage = ERROR_COPY[lang][errorKind][required ? 'required' : 'optional']
  const t = UI_COPY[lang]

  return (
    <div className="space-y-2">
      <label className="block text-sm font-medium text-gray-700">
        GPS Location{required && <span className="text-red-500 ml-0.5">*</span>}
      </label>

      {state === 'idle' && (
        <button
          type="button"
          onClick={capture}
          className={`flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round"
              d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          {t.captureBtn}
        </button>
      )}

      {state === 'loading' && (
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <svg className="w-4 h-4 animate-spin text-blue-500" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
          </svg>
          {t.gettingLocation}
        </div>
      )}

      {state === 'captured' && coords && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1 px-2 py-1 bg-green-50 text-green-700 text-xs rounded-full border border-green-200">
            <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
            {t.captured}
          </span>
          <span className="text-xs text-gray-400">
            {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
          </span>
          <button type="button" onClick={capture}
            className={`inline-flex items-center text-xs text-blue-600 hover:underline ${TAP_MD}`}>{t.recapture}</button>
        </div>
      )}

      {state === 'error' && (
        <div className="space-y-2">
          <div className="flex items-start gap-2 flex-wrap">
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border font-medium ${
              required
                ? 'bg-red-50 text-red-700 border-red-200'
                : 'bg-gray-100 text-gray-500 border-gray-200'
            }`}>
              <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M12 3a9 9 0 100 18A9 9 0 0012 3z" />
              </svg>
              <span>{errorMessage}</span>
            </span>
            <button type="button" onClick={capture}
              className={`inline-flex items-center text-xs text-blue-600 hover:underline font-medium ${TAP_MD}`}>Try again</button>
            <button
              type="button"
              onClick={() => setShowHelp((v) => !v)}
              aria-expanded={showHelp}
              aria-controls="location-capture-help"
              className={`inline-flex items-center gap-0.5 text-xs text-blue-600 hover:underline font-medium ${TAP_MD}`}
            >
              {t.howToFix}
              <svg className={`w-3 h-3 transition-transform ${showHelp ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {/* Shows the OTHER language's name — tapping switches everything
                (pill, callout, hint, steps) and is remembered on this device. */}
            <button type="button" onClick={toggleLang}
              className={`inline-flex items-center text-xs text-gray-400 hover:text-gray-600 hover:underline ${TAP_MD}`}>
              {t.langToggle}
            </button>
          </div>

          {/* In-app browsers (Messenger, Viber, …) break GPS + camera even when
              the phone is fine. Detected → name the app and the way out. Not
              detected → still surface the tip for location errors, because the
              detection can miss and the guard can't self-diagnose this one. */}
          {env.inApp ? (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
              {env.inApp === 'another app' ? t.inAppGeneric : t.inAppNamed(env.inApp)}
              {t.inAppMid}
              <span className="font-medium">“Open in browser”</span>
              {t.inAppEnd}
            </p>
          ) : (errorKind === 'unavailable' || errorKind === 'timeout') && (
            <p className="text-xs text-gray-500">
              {t.hintLead}
              <span className="font-medium">“Open in browser”</span>
              {t.hintEnd}
            </p>
          )}

          {showHelp && (
            <div id="location-capture-help" className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2.5 space-y-2">
              {helpStepGroups(errorKind, env.platform, lang).map((group) => (
                <div key={group.heading ?? 'steps'}>
                  {group.heading && <p className="text-xs font-semibold text-gray-700 mb-1">{group.heading}</p>}
                  <ol className="list-decimal pl-4 space-y-1 text-xs text-gray-600">
                    {group.steps.map((step) => <li key={step}>{step}</li>)}
                  </ol>
                </div>
              ))}
              <p className="text-xs text-gray-400">{t.stillStuck}</p>
            </div>
          )}
        </div>
      )}

      <input type="hidden" name="latitude"  value={coords?.lat ?? ''} />
      <input type="hidden" name="longitude" value={coords?.lng ?? ''} />
      <input type="hidden" name="accuracy"  value={coords?.accuracy ?? ''} />
    </div>
  )
}
