// Unit test for the static-channel-topic guard's matcher
// (`scripts/lib/static-channel-matchers.mjs`, used by `npm run check:channels`).
//
// **Why this file exists: a guard that misses an offender is silent.**
// `supabase.channel(topic)` dedupes by topic on the module-singleton browser
// client, so a static string-literal topic returns the previous, still-joined
// channel on a re-subscribe and crashes the page. A guard that fails to catch
// one prints the exact same cheerful ✔ as a guard that caught everything — so
// the assertions below are dominated by NEGATIVES: the spellings that must
// NOT be flagged, and the spellings that DO get away with it today (pinned,
// not silently "fixed").
//
// One real blind spot was found and fixed while writing this file: the
// original guard tested its regex against each LINE independently. `\s`
// matches a newline, but splitting the file into lines first means there is
// never a newline *inside* a line for it to match — so `.channel(\n  'x'\n)`
// was invisible. That style is not hypothetical: the tree already has a
// multi-line `.channel(\n  \`...\`,\n)` call
// (lib/hooks/useDashboardRealtime.tsx) — had its argument been a plain
// string instead of a template literal, the guard would have said ✔ on a
// real offender. `staticTopicHits` now scans the whole file text instead of
// line-by-line, so `\s*` can cross the newline the way it always implied it
// could.

import { describe, it, expect } from 'vitest'
import { STATIC_TOPIC, staticTopicHits } from '../lib/static-channel-matchers.mjs'

describe('STATIC_TOPIC', () => {
  it('does NOT match the allowed spellings', () => {
    // Template literal topic — the recommended fix.
    expect(STATIC_TOPIC.test('supabase.channel(`name:${x}`)')).toBe(false)
    // A variable topic.
    expect(STATIC_TOPIC.test('supabase.channel(topic)')).toBe(false)
    expect(STATIC_TOPIC.test('supabase.channel(channelName)')).toBe(false)
    // A call built with a unique suffix via concatenation of two variables.
    expect(STATIC_TOPIC.test('supabase.channel(base + suffix)')).toBe(false)
  })

  it('matches the offending spellings', () => {
    expect(STATIC_TOPIC.test(`supabase.channel('name')`)).toBe(true)
    expect(STATIC_TOPIC.test(`supabase.channel("name")`)).toBe(true)
    // Arbitrary whitespace between `(` and the quote.
    expect(STATIC_TOPIC.test(`supabase.channel(  'name')`)).toBe(true)
    expect(STATIC_TOPIC.test(`supabase.channel(\t"name")`)).toBe(true)
  })

  it('does not fire on near-misses that merely resemble a channel call', () => {
    // `.channels(` (plural) is a different, unrelated call — must not match.
    expect(STATIC_TOPIC.test(`supabase.channels('name')`)).toBe(false)
    // A method that merely ENDS in "channel" is a different receiver, not a
    // static-topic call — the leading `.` in the regex is what keeps this
    // from matching e.g. `getChannel('name')` or `myChannel('name')`.
    expect(STATIC_TOPIC.test(`getChannel('name')`)).toBe(false)
    expect(STATIC_TOPIC.test(`myChannel('name')`)).toBe(false)
  })
})

describe('staticTopicHits', () => {
  it('reports 1-based line numbers, correctly, for a single-line offender', () => {
    const src = `import x from 'y'\nconst ch = supabase.channel('static-topic')\nch.subscribe()`
    const hits = staticTopicHits(src)
    expect(hits).toHaveLength(1)
    expect(hits[0].line).toBe(2)
    expect(hits[0].text).toBe(`const ch = supabase.channel('static-topic')`)
  })

  it('reports one hit per offender, in file order, across multiple lines', () => {
    const src = [
      `function a() {`,
      `  return supabase.channel('a-topic')`,
      `}`,
      `function b() {`,
      `  return supabase.channel("b-topic")`,
      `}`,
    ].join('\n')
    const hits = staticTopicHits(src)
    expect(hits.map((h) => h.line)).toEqual([2, 5])
    expect(hits[0].text).toContain('a-topic')
    expect(hits[1].text).toContain('b-topic')
  })

  it('finds nothing in a file that only uses allowed spellings', () => {
    const src = [
      `const a = supabase.channel(\`name:\${id}\`)`,
      `const b = supabase.channel(topic)`,
      `const c = supabase.channel(base + suffix)`,
    ].join('\n')
    expect(staticTopicHits(src)).toEqual([])
  })

  // Regression: the guard used to split the source into lines and test each
  // line independently, so a `.channel(` call whose string argument sits on
  // a LATER line than the `(` was never seen — `\s*` never got a newline to
  // cross because there was no newline left inside either line. Pinned here
  // as a fixed behaviour, not just a documented gap: this scanner reads the
  // whole file text, so `\s*` in STATIC_TOPIC spans the line break.
  it('catches a static topic split across lines (the multi-line blind spot)', () => {
    const src = [
      `const ch = supabase.channel(`,
      `  'static-topic',`,
      `)`,
    ].join('\n')
    const hits = staticTopicHits(src)
    expect(hits).toHaveLength(1)
    // The reported line is where the match STARTS — the `.channel(` line —
    // not the line the string literal itself lands on.
    expect(hits[0].line).toBe(1)
  })

  it('does not let a multi-line call with an allowed argument false-positive', () => {
    // The real shape in lib/hooks/useDashboardRealtime.tsx — a template
    // literal argument broken onto its own line. Must stay clean.
    const src = [
      `const ch = supabase.channel(`,
      '  `dashboard-admin:${userId}:${Math.random().toString(36).slice(2)}`,',
      `)`,
    ].join('\n')
    expect(staticTopicHits(src)).toEqual([])
  })

  // Documented, not "fixed": this scanner has no comment- or string-literal-
  // awareness (unlike the tap-target guard's stripComments). A `.channel('x')`
  // mentioned in a `//` comment is reported as a live offender. That is a
  // false POSITIVE — the guard errors loudly and a human dismisses it — never
  // a false negative, so it doesn't carry the silent-failure risk this whole
  // exercise is about. Pinned as the actual, current behaviour.
  it('flags a channel() literal even when it sits inside a // comment (pinned, not a silent bug)', () => {
    const src = `// TODO: migrate off supabase.channel('legacy-topic')`
    const hits = staticTopicHits(src)
    expect(hits).toHaveLength(1)
    expect(hits[0].line).toBe(1)
  })
})

// 🚨 The blind spot that is LIVE, not hypothetical. `supabase.channel(channelName)`
// is already this codebase's own idiom — `app/(showcase)/…/useSoundoffFeed.ts:61`
// and `useCriticalIncidentFeed.ts:59` both write it, and both are correct today.
// But the raw regex cannot see through the identifier, so on those two files the
// guard printed the same ✔ whether the const held a unique template or a bare
// string literal. The verdict could not change, which makes the delete-and-restore
// positive control on them meaningless — in a guard whose miss is a production
// crash, not a small tap target.
describe('resolving the topic expression — indirection and conditionals', () => {
  it('sees through a same-file const to a static literal', () => {
    const src = `const TOPIC = 'showcase-soundoffs'\nchannel = supabase.channel(TOPIC)`
    const hits = staticTopicHits(src)
    expect(hits).toHaveLength(1)
    // reported at the `.channel(` call, and told which binding to go and change
    expect(hits[0].line).toBe(2)
    expect(hits[0].via).toBe('TOPIC')
  })

  it('stays silent when that same const holds a unique template — the real shape', () => {
    const src = [
      'const channelName = `showcase-soundoffs:${Math.random().toString(36).slice(2)}`',
      'channel = supabase.channel(channelName)',
    ].join('\n')
    expect(staticTopicHits(src)).toEqual([])
  })

  it('reads a conditional argument, and any static BRANCH is a static topic', () => {
    // Opposite polarity to the tap-target guard's union, and correct for the
    // same reason: a hit here is a DEFECT, and a branch that renders a bare
    // literal dedupes on that branch whatever the other one does.
    expect(staticTopicHits(`supabase.channel(isAdmin ? 'admin-feed' : 'guard-feed')`)).toHaveLength(1)
    expect(staticTopicHits('supabase.channel(isAdmin ? `a:${id}` : \'guard-feed\')')).toHaveLength(1)
    expect(staticTopicHits('supabase.channel(isAdmin ? `a:${id}` : `g:${id}`)')).toEqual([])
  })

  // The load-bearing negatives: an unprovable expression stays SILENT, so the
  // resolver can only ever add true positives, never false ones.
  it('stays silent on everything it cannot prove static', () => {
    expect(staticTopicHits('supabase.channel(topic)')).toEqual([])          // a parameter or prop
    expect(staticTopicHits('supabase.channel(base + suffix)')).toEqual([])  // concatenation
    expect(staticTopicHits('supabase.channel(makeTopic())')).toEqual([])    // a call
    expect(staticTopicHits('supabase.channel(opts.topic)')).toEqual([])     // a member access
    expect(staticTopicHits('const T = makeTopic()\nsupabase.channel(T)')).toEqual([])
  })

  it('still handles the multi-line and near-miss cases the same way', () => {
    expect(staticTopicHits(`const ch = supabase.channel(\n  'static-topic',\n)`)).toHaveLength(1)
    expect(staticTopicHits(`supabase.channels('name')`)).toEqual([])
    expect(staticTopicHits(`getChannel('name')`)).toEqual([])
  })
})
