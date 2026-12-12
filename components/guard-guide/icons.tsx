import {
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  ClipboardCheck,
  Clock,
  Flame,
  Footprints,
  Gavel,
  LogOut,
  MessageSquareShare,
  MessagesSquare,
  Phone,
  PhoneIncoming,
  Plane,
  ScanSearch,
  Shield,
  ShieldAlert,
  Shirt,
  Siren,
  Timer,
  UserCheck,
  Wallet,
  type LucideIcon,
} from "lucide-react";

/**
 * Every lucide icon the guide content names (`Section.icon`), as a static map
 * so the bundle only carries these. Adding a section with a new icon means
 * adding it here; icons.test.tsx fails until you do.
 */
export const GUIDE_ICONS = {
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  ClipboardCheck,
  Clock,
  Flame,
  Footprints,
  Gavel,
  LogOut,
  MessageSquareShare,
  MessagesSquare,
  Phone,
  PhoneIncoming,
  Plane,
  ScanSearch,
  Shield,
  ShieldAlert,
  Shirt,
  Siren,
  Timer,
  UserCheck,
  Wallet,
} as const satisfies Record<string, LucideIcon>;

export type GuideIconName = keyof typeof GUIDE_ICONS;

export function isGuideIconName(name: string): name is GuideIconName {
  return Object.prototype.hasOwnProperty.call(GUIDE_ICONS, name);
}

/** A section's icon by its stored name. Renders nothing for an unknown name. */
export function GuideIcon({ name, className }: { name: string; className?: string }) {
  if (!isGuideIconName(name)) return null;
  const Icon = GUIDE_ICONS[name];
  return <Icon aria-hidden="true" className={className} />;
}
