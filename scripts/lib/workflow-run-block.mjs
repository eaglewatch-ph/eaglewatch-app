// Pull the shell body out of a workflow's `run: |` block so a test can actually
// RUN it, instead of asserting things about the YAML as text.
//
// A regex over a workflow file proves only that some characters are present; it
// passes just as happily when the script it is describing is broken. The two
// `gh` fixes in .github/ are shell logic, and shell logic is testable — extract
// it, put a stub `gh` on PATH, and observe what it does.
//
// Deliberately narrow: it handles the one-`run:`-block files it is used on and
// refuses anything else rather than guessing. Both call sites assert no `${{ }}`
// expression survives into the body, which would not be valid bash.

/**
 * @param {string} yamlText  full contents of a workflow or composite action
 * @returns {string} the de-dented shell body of the file's only `run: |` block
 */
export function extractRunBlock(yamlText) {
  const lines = yamlText.split('\n')
  const starts = lines.flatMap((l, i) => (/^\s*run: \|\s*$/.test(l) ? [i] : []))
  if (starts.length !== 1) {
    throw new Error(`expected exactly one \`run: |\` block, found ${starts.length}`)
  }
  const start = starts[0]
  const openIndent = lines[start].match(/^\s*/)[0].length

  const body = []
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') {
      body.push('')
      continue
    }
    if (lines[i].match(/^\s*/)[0].length <= openIndent) break
    body.push(lines[i])
  }

  const indents = body.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length)
  const dedent = Math.min(...indents)
  const script = body.map((l) => l.slice(dedent)).join('\n')

  if (script.includes('${{')) {
    throw new Error('run block still contains a ${{ }} expression; it is not runnable as bash')
  }
  return script
}
