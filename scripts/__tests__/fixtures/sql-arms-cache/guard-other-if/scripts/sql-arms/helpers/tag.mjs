import { pathToFileURL } from 'node:url'

export const tag = () => `-- ${typeof pathToFileURL}`

// A real pathToFileURL binding, but a different condition: not the exact run-as-a-script guard.
if (process.argv[1] === pathToFileURL('/x.mjs').href) {
  process.exitCode = 1
}
