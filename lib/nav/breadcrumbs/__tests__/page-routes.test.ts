import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectPageRoutes, renderPageRoutes } from '../../../../scripts/gen-page-routes.mjs'

describe('page-routes.generated.ts', () => {
  it('matches the pages on disk (run `npm run gen:page-routes` if this fails)', () => {
    const onDisk = readFileSync(join(__dirname, '..', 'page-routes.generated.ts'), 'utf8')
    expect(onDisk).toBe(renderPageRoutes(collectPageRoutes()))
  })
})
