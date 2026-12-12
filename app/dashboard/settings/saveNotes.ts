// app/dashboard/settings/saveNotes.ts
// Fixed wording (house rule S) for a Settings save that came back ok while a recovery refresh was still owed from an earlier rejected save
// (issue #1966). That refresh may have loaded values the user did not pick in this edit (the rejected save committed after all), and the ok
// result's revalidation reloads the form from the server, so a plain "Saved." would describe a state the screen no longer shows.
export const SAVED_THEN_RELOADED_TEXT = 'Saved. Your settings were refreshed — please check them.'
