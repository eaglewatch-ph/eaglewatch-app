'use client'

import Link from 'next/link'
import SignOutMenuItem from '@/components/nav/SignOutMenuItem'
import { buttonVariants } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { useGuardLang, type GuardLang } from '@/lib/guard-lang'
import { TAP } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const COPY: Record<GuardLang, {
  title: string
  body: (name: string) => string
  own: string
  carryOn: (name: string) => string
}> = {
  en: {
    title: 'Is this you?',
    body: (name) => `This phone is signed in to the new EagleWatch address as ${name}. If that is not you, sign in with your own account before you file anything.`,
    own: 'Sign in with my own account',
    carryOn: (name) => `Continue as ${name}`,
  },
  tl: {
    title: 'Ikaw ba ito?',
    body: (name) => `Naka-sign in ang phone na ito sa bagong address ng EagleWatch bilang ${name}. Kung hindi ikaw iyan, mag-sign in gamit ang sarili mong account bago ka mag-file ng kahit ano.`,
    own: 'Mag-sign in gamit ang sarili kong account',
    carryOn: (name) => `Magpatuloy bilang ${name}`,
  },
}

/** The question for a phone signed in here as someone other than the account that moved. `back` is this check's own
 *  URL, so whoever signs in instead is compared again. */
export default function MovedQuestion({ userId, name, to, back }: { userId: string; name: string; to: string; back: string }) {
  const lang = useGuardLang()
  const t = COPY[lang]
  // The language choice is saved per address, so a phone's first visit here starts in English: say it in both.
  const other = COPY[lang === 'en' ? 'tl' : 'en']
  return (
    <div className="mx-auto w-full max-w-md px-4 py-6 md:py-8">
      <Panel className="space-y-4">
        <PageHeading title={t.title} />
        <p className="break-words text-sm">{t.body(name)}</p>
        <p className="break-words text-sm text-muted-foreground">{other.body(name)}</p>
        <div className="flex flex-col gap-2">
          {/* The app's one sign-out: its offline block and waiting-reports warning come with it. */}
          <SignOutMenuItem userId={userId} next={back} label={t.own} className={cn(buttonVariants(), 'h-auto justify-center whitespace-normal text-center hover:text-primary-foreground')} />
          <Link href={to} className={cn(TAP, 'flex items-center justify-center break-words text-center text-sm text-link underline')}>
            {t.carryOn(name)}
          </Link>
        </div>
      </Panel>
    </div>
  )
}
