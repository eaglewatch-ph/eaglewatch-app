/** One head SA of a client, with what the server learned about their login(s). */
export type HeadSaRow = {
  employeeId: string
  fullName: string
  employeeType: string | null
  status: string | null
  /** Some usable login also holds the supervisor role. null = unknown / no usable login. */
  hasSupervisorRole: boolean | null
  /** At least one login (employees.user_id or linked_user_ids) resolves to a profile. */
  linked: boolean
  /** At least one linked login is active AND holds the `sa` role. */
  hasUsableLogin: boolean
  /**
   * The login flags above are NOT trustworthy for this row, so no verdict may be drawn from them:
   *  - 'unsaved': picked in the editor this session, never checked against the server (client-only).
   *  - 'unavailable': the server could not read the login data (profiles lookup failed on load, or the
   *    re-read right after a save failed). The grant itself is real; only the verdict is unknown.
   */
  unverified?: 'unsaved' | 'unavailable'
}
