// The point of LazyDialog is to keep the Radix dialog code out of First Load JS.
// That only holds while the eager modules never import it statically — one
// innocent `import QuickFileModal from './QuickFileModal'` (or a type-looking
// import that is not `import type`) silently puts the whole tree back and every
// functional test still passes. This reads the sources and fails on that.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8')

/** Specifiers of every STATIC value import / re-export (`import type` is erased, so it is fine). */
function staticImports(source: string): string[] {
  const out: string[] = []
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm
  for (const m of source.matchAll(re)) out.push(m[1])
  return out
}

const HEAVY = [
  /(^|\/)QuickFileModal$/,
  /(^|\/)alert-dialog$/,
  /(^|\/)ConfirmActionDialogInner$/,
  /(^|\/)CmdKDialog$/,
  /(^|\/)ui\/command$/,
  /(^|\/)ui\/sheet$/,
  /(^|\/)ui\/dialog$/,
  /(^|\/)ActivityDrawer$/,
  /(^|\/)BroadcastAnnouncementModal$/,
  /(^|\/)SupervisorsPortalMoreSheet$/,
  /^radix-ui$/,
  /^@radix-ui\//,
]

describe('static import scanner', () => {
  it('sees static value imports and ignores import type and import()', () => {
    const src = [
      "import A from './QuickFileModal'",
      "import { B,\n  C } from '@/components/ui/alert-dialog'",
      "import './side-effect'",
      "export { D } from './ConfirmActionDialogInner'",
      "import type { T } from './ConfirmActionDialogInner'",
      "const lazy = () => import('./QuickFileModal')",
      "// import Z from './QuickFileModal'",
    ].join('\n')
    expect(staticImports(src)).toEqual([
      './QuickFileModal',
      '@/components/ui/alert-dialog',
      './side-effect',
      './ConfirmActionDialogInner',
    ])
  })
})

describe('lazy dialog bundle boundaries', () => {
  const eager: Array<[string, string]> = [
    ['components/quick-file/QuickFileProvider.tsx', './QuickFileModal'],
    ['components/ConfirmActionDialog.tsx', './ConfirmActionDialogInner'],
    ['components/cmdk/CmdKDialogLazy.tsx', './CmdKDialog'],
    ['components/dashboard/activity/ActivityDrawerHost.tsx', './ActivityDrawer'],
    ['components/dashboard/launchpad/PowerUserRow.tsx', './BroadcastAnnouncementModal'],
    ['components/nav/SupervisorsPortalBottomBar.tsx', './SupervisorsPortalMoreSheet'],
  ]

  for (const [file, lazyTarget] of eager) {
    it(`${file} reaches its heavy dialog only through import()`, () => {
      const source = read(file)
      const bad = staticImports(source).filter((s) => HEAVY.some((re) => re.test(s)))
      expect(bad).toEqual([])
      expect(source).toContain(`import('${lazyTarget}')`)
    })
  }

  it('components/ui/lazy-dialog.tsx imports no Radix and no components/ui wrapper', () => {
    const bad = staticImports(read('components/ui/lazy-dialog.tsx')).filter(
      (s) => /^radix-ui$/.test(s) || /^@radix-ui\//.test(s) || /^@\/components\/ui\//.test(s),
    )
    expect(bad).toEqual([])
  })
})
