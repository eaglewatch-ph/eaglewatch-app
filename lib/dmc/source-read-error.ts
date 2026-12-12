/**
 * The DMC builder could not read the store's DTR completely (a failed or malformed read). A DMC built from a partial read would print
 * a clean zero-hours chart, so callers refuse before any upload or save. Constant message: never carries the database's own text.
 * Kept in its own module so action files import it without pulling in the PDF renderer.
 */
export class DmcSourceReadError extends Error {
  constructor() {
    super('DMC source read failed')
    this.name = 'DmcSourceReadError'
  }
}
