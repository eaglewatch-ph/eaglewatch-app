// The runner does `for (const arm of spec.arms)`: an iterable that is not an Array runs arbitrary code.
export default { fixture: '', payload: 'select 1', arms: new Set([{ name: 'x' }]) }
