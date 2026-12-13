/** The database (42883 function, 42P01 table) or PostgREST (PGRST202 function, PGRST205 table; schema cache) says the object is not there: its migration is not applied
 *  (or was rolled back). That is an answer ("there is nothing to read"), not a failed read. */
export function isMissingObjectCode(error: { code?: string }): boolean {
  return error.code === '42883' || error.code === '42P01' || error.code === 'PGRST202' || error.code === 'PGRST205'
}
