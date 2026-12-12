export default { fixture: '', payload: 'select 1', arms: [{ check: process.versions.node.startsWith('24') ? 'SELECT 1;' : 'select 2' }] }
