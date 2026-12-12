// A non-plain object can carry accessors on its prototype chain.
class Payload { toString() { return 'select 1' } }
export default { fixture: '', payload: 'select 1', arms: [{ name: 'x', setup: new Payload() }] }
