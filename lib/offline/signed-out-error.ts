// lib/offline/signed-out-error.ts
// Thrown by submitWithOfflineFallback when the ONLINE submit was answered "signed out" (#2034): the
// server found no signed-in user BEFORE writing anything (an action's thrown signed-out Error, or the middleware's 401), with no navigation. Not a save (so no retry-streak reset and
// no navigation as if filed) and not an OfflineQueueError (nothing failed to reach the phone's storage, and enqueue
// would refuse anyway: the signed-out phone owns no queue). The form's catch words it via offlineSaveErrorMessage.

export class SignedOutError extends Error {
  constructor() {
    super('Signed out: the report was not sent.')
    this.name = 'SignedOutError'
  }
}
