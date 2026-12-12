// lib/sa-payroll/corrections/request-messages.ts
// CLIENT-SAFE. The fixed strings the request / review actions return, in one table used by the actions AND the tests so a
// message cannot drift. A caught error never reaches the user (Rule S): the raw error goes to console.error server-side.

export const REQUEST_ERRORS = {
  notSignedIn: 'Not authenticated',
  notYours: 'You can only ask for a correction on your own sound-offs.',
  unavailable: 'Corrections are unavailable right now — try again later.',
  alreadyWaiting: 'You already have a correction request waiting for this sound-off.',
  tooMany: 'You already have 10 correction requests waiting. Wait for a reviewer to decide some, or cancel one.',
  notOpenAny: 'This sound-off is no longer an open duty — reload the page.',
  couldNotSend: 'Could not send the request — try again.',
  requestNotFound: 'Request not found.',
  alreadyHandled: 'That request was already handled.',
  alreadyWaitingReload: 'A request is already waiting for this sound-off — reload the page.',
  alreadyDecidedReload: 'This request was already decided — reload the page to see the result.',
  network: 'Could not reach the server — reload the page and try again.',   // a REJECTED server action (deploy invalidated the action id) or a network failure; never e.message
  notYourRequest: 'Only requests you sent can be cancelled.',
  couldNotCancel: 'Could not cancel the request — try again.',
  // preview refusals the SA must not read in the admin's words (preview.ts words them for a reviewer)
  periodSettled: 'This period is already submitted or decided — ask your reviewer.',
  wouldWorsen: "That fix would leave more incomplete duties than there are now, so it can't be sent. Pick a different fix, or ask your reviewer.",
  previewUnavailable: "Couldn't show the effect right now — you can still send your request.",
} as const

/** Actions return a discriminated code next to the fixed string so the client reacts without parsing text. */
export type RequestFailureCode = 'already_waiting' | 'handled' | 'too_many' | 'other'

export const REVIEW_ERRORS = {
  notSaFiled: 'This fix was started by an admin — use Retry or Cancel on the Waiting list.',
  saFiled: 'An SA sent this request — use Approve or Reject.',
  noteRequired: 'Add a note so the SA knows why.',
  noteTooLong: 'Keep the note under 500 characters.',
  changedSinceLooked: 'Sound-offs changed since you looked — open the preview again.',
  requestOutOfDate: 'Out of date — the sound-offs changed since the SA asked. Reject with a note, or the SA re-requests.',
  requestOutOfDateRejectNote: 'Sound-off changed — please request again.',
  rejectPrefillFixedElsewhere: 'Fixed another way.',
  decidedButNotNotified: 'Decision saved, but the SA could not be notified.',
  couldNotDecide: 'Could not save the decision — try again.',
  noLonger: 'No longer an open duty — it was fixed another way. Reject it to clear it.',
  adjustedNoteRequired: 'Add a note so the SA knows why the time changed.',
  adjustNotAllowed: "A different time can only be applied when approving an SA's request.",
} as const

/** Why a request's form input was refused before anything was sent (request-input.ts). Fixed text; the input is never echoed. */
export const REQUEST_INPUT_ERRORS = {
  badKind: 'Choose what needs fixing.',
  reasonRequired: 'Say what happened, in a few words.',
  reasonTooLong: 'Keep the reason to 500 characters or fewer.',
  timeRequired: 'Enter the date and time.',
  timeInvalid: 'That date and time is not valid.',
  timeNotAllowed: 'This fix does not take a time.',
} as const
