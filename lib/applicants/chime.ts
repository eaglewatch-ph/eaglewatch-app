// lib/applicants/chime.ts
//
// "Your number is called": two WebAudio beeps (no sound file) and a vibration. A browser only lets a page make sound
// after a tap, so `enableSound` runs from the "Sound on" button; until then `chime` just vibrates where it can.

type AudioContextCtor = typeof AudioContext

let context: AudioContext | null = null

function beep() {
  if (!context) return
  try {
    // A phone that was locked suspends the context; this wakes it where the browser allows.
    if (context.state !== 'running') void context.resume().catch(() => {})
    const start = context.currentTime
    for (const [at, frequency] of [[0, 880], [0.25, 1320]] as const) {
      const tone = context.createOscillator()
      const volume = context.createGain()
      tone.frequency.value = frequency
      volume.gain.setValueAtTime(0.4, start + at)
      volume.gain.exponentialRampToValueAtTime(0.001, start + at + 0.22)
      tone.connect(volume)
      volume.connect(context.destination)
      tone.start(start + at)
      tone.stop(start + at + 0.22)
    }
  } catch {
    // No sound is never an error: the screen says the same thing.
  }
}

export function isSoundOn(): boolean {
  return context !== null
}

/** Call from a tap. Plays the tone once, so the person hears that it works. False: this browser has no sound. */
export function enableSound(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const Ctor: AudioContextCtor | undefined =
      window.AudioContext ?? (window as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
    if (!Ctor) return false
    context ??= new Ctor()
    beep()
    return true
  } catch {
    return false
  }
}

export function chime(): void {
  beep()
  try {
    navigator.vibrate?.([300, 150, 300])
  } catch {
    // iOS has no vibrate; some browsers refuse it before the first tap.
  }
}
