// PUBLIC (no auth): the room screen. It reads nothing on the server: the screen key's cookie belongs to
// /api/public/apply/screen only, so the page asks that route from the browser.

import type { Metadata } from 'next'
import RoomScreen from './RoomScreen'

export const metadata: Metadata = {
  title: 'Room screen',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default function ScreenPage() {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  // without the scheme: people type it from across the room
  return <RoomScreen applyAddress={`${base.replace(/^https?:\/\//, '').replace(/\/+$/, '')}/apply`} />
}
