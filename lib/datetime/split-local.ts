// Split/join a "YYYY-MM-DDTHH:mm" local datetime string into date + time parts.
export function splitLocalDateTime(v: string | null | undefined): { date: string; time: string } {
  if (!v) return { date: '', time: '' }
  const [d, t = ''] = v.split('T')
  return { date: d ?? '', time: t.slice(0, 5) }
}
export function joinLocalDateTime(date: string, time: string): string {
  if (!date) return ''
  return `${date}T${time || '00:00'}`
}
