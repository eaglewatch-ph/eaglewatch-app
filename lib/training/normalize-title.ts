// How two module / curriculum titles are compared for "already exists".
export function normalizeTitle(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}
