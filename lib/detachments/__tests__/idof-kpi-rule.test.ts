import { describe, expect, it } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import { IDOF_DEPLOYED_RULE_FROM, idofDeployedRuleNote } from '../idof-kpi-rule'

describe('idofDeployedRuleNote', () => {
  it('is null before the rule starts', () => {
    expect(idofDeployedRuleNote('2026-10-14', '2026-10-15')).toBeNull()
  })
  it('names the start date and the rule from that day on', () => {
    expect(idofDeployedRuleNote('2026-10-15', '2026-10-15'))
      .toBe('From Oct 15, 2026, Deployed counts guards and supervisors on duty (SAs only at the main office).')
  })
  it('defaults to the shipped start date: hidden the day before, shown from the start day', () => {
    expect(idofDeployedRuleNote(addDaysPHT(IDOF_DEPLOYED_RULE_FROM, -1))).toBeNull()
    expect(idofDeployedRuleNote(IDOF_DEPLOYED_RULE_FROM)).toContain(IDOF_DEPLOYED_RULE_FROM.slice(0, 4))
  })
})
