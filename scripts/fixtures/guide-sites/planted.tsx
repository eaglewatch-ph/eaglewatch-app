// Planted fixture for scripts/check-guide-sites.mjs: read ONLY by the guard's self-test.
// Counts are pinned in FIXTURE_EXPECTED (scripts/lib/guide-sites-matchers.mjs).

export function Planted() {
  return (
    <ul>
      {/* HIT 1: a real client's name in guide text */}
      <li>Approves — Eton&rsquo;s 76 / 58 cleared in one click</li>
      {/* decoys: the name inside a longer word is not the client */}
      <li>The skeleton screen, a Etonic blend, Eaton Road</li>
      {/* real-site-ok: planted fixture, a marker with a reason on the line above excuses the hit */}
      <li>Eton is excused here</li>
      <li>Eton is excused here too</li> {/* real-site-ok: planted fixture, same-line marker */}
      {/* real-site-ok: */}
      <li>HIT 2: the marker above has no reason, so this Eton still counts</li>
    </ul>
  )
}

// A marker token inside a string is not a marker, so HIT 3 below stays a hit.
export const quoted = 'real-site-ok: not a comment'
export const HIT_3 = 'Eton'
