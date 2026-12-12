// A getter runs when the runner reads `spec.fixture` — long after the recorder was restored.
export default { get fixture() { return 'select 1' }, payload: 'select 1', arms: [] }
