const { platform } = process
export default { fixture: '', payload: 'select 1', arms: [{ check: platform === 'linux' ? 'SELECT 1;' : 'select 2' }] }
