// lib/offline/retired-forms.ts
// Forms that no longer exist in the app. A phone can still hold an unsent copy
// saved before the retirement; the drain fails it with a plain-English message
// (shown in the hub's "Couldn't send" list, which has a Discard button).

export const RETIRED_FORMS: Readonly<Record<string, string>> = {
  'accessibility-sp': 'Supervisor Accessibility',
  'accessibility-det': 'Supervisor Accessibility',
}

export const UNKNOWN_FORM_MESSAGE =
  "This form isn't supported by this version of the app. Reload the app and tap Retry; if it still fails, file it again."

export function isRetiredForm(formId: string): boolean {
  return Object.prototype.hasOwnProperty.call(RETIRED_FORMS, formId)
}

export function retiredFormMessage(formId: string): string {
  return `${RETIRED_FORMS[formId]} was retired, so this saved form was not filed and can't be sent. Your other saved forms are not affected — tap Discard to remove it.`
}
