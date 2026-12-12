import { MonitorSmartphone, MonitorPlay, MapPin, Target, ClipboardList, Inbox, Wifi, FileText, BookOpen } from 'lucide-react'
import type { NavIconKey } from '@/lib/nav/admin-nav'

// The sidebar icon set, shared by the sidebar, the favourites section and the
// Cmd-K palette. Plain JSX (no 'use client'): usable from server and client.

function ListIcon() {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 10h16M4 14h16M4 18h16" />
    </svg>
  )
}

export const NAV_ICONS: Record<NavIconKey, () => React.ReactNode> = {
  list: () => <ListIcon />,
  dashboard: () => (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 5a1 1 0 011-1h4a1 1 0 011 1v6a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM14 5a1 1 0 011-1h4a1 1 0 011 1v3a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 16a1 1 0 011-1h4a1 1 0 011 1v3a1 1 0 01-1 1H5a1 1 0 01-1-1v-3zM14 13a1 1 0 011-1h4a1 1 0 011 1v6a1 1 0 01-1 1h-4a1 1 0 01-1-1v-6z" />
    </svg>
  ),
  bell: () => (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
    </svg>
  ),
  graduation: () => (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 14l9-5-9-5-9 5 9 5z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 14l6.16-3.422a12.083 12.083 0 01.665 6.479A11.952 11.952 0 0012 20.055a11.952 11.952 0 00-6.824-2.998 12.078 12.078 0 01.665-6.479L12 14z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 14l9-5-9-5-9 5 9 5zm0 0l6.16-3.422a12.083 12.083 0 01.665 6.479A11.952 11.952 0 0012 20.055a11.952 11.952 0 00-6.824-2.998 12.078 12.078 0 01.665-6.479L12 14zm-4 6v-7.5l4-2.222" />
    </svg>
  ),
  users: () => (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
    </svg>
  ),
  gear: () => (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  ),
  'account-gear': () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-5 w-5">
      <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 3.75h3l.4 2.2a6.7 6.7 0 011.9 1.1l2.1-.8 1.5 2.6-1.7 1.4a6.8 6.8 0 010 2.2l1.7 1.4-1.5 2.6-2.1-.8a6.7 6.7 0 01-1.9 1.1l-.4 2.2h-3l-.4-2.2a6.7 6.7 0 01-1.9-1.1l-2.1.8-1.5-2.6 1.7-1.4a6.8 6.8 0 010-2.2L4.1 8.85l1.5-2.6 2.1.8a6.7 6.7 0 011.9-1.1l.4-2.2z" />
      <circle cx="12" cy="12" r="2.6" />
    </svg>
  ),
  'file-text': () => <FileText className="w-full h-full" />,
  wifi: () => <Wifi className="w-full h-full" />,
  inbox: () => <Inbox className="w-full h-full" />,
  'map-pin': () => <MapPin className="w-full h-full" />,
  target: () => <Target className="w-full h-full" />,
  'monitor-play': () => <MonitorPlay className="w-full h-full" />,
  'monitor-smartphone': () => <MonitorSmartphone className="w-full h-full" />,
  'clipboard-list': () => <ClipboardList className="w-full h-full" />,
  'book-open': () => <BookOpen className="w-full h-full" />,
}

export function navIcon(key?: NavIconKey): React.ReactNode {
  // Unknown keys (a stale stored value) fall back to the list icon too.
  return (key ? (NAV_ICONS[key] ?? NAV_ICONS.list) : NAV_ICONS.list)()
}
