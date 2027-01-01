// Synthetic sites and people for the promotion order tests.
import type { FactLine, FactSite, OrderLine, OrderSite } from '../types'

export const factLine = (detachmentId: string, employeeId: string, over: Partial<FactLine> = {}): FactLine => ({
  detachmentId, employeeId, name: `Sample, ${employeeId}`, position: 'Supervisor', shift: 'DS', label: 'SPV',
  supervisorSince: '2024-01-05', positionSince: '2025-02-01', client: null, agency: null, recorded: null, mainRecorded: null, isPlaceholder: false, ...over,
})

export const factSite = (id: string, lines: FactLine[], over: Partial<FactSite> = {}): FactSite => ({
  id, name: `Site ${id}`, location: `${id} Road`, status: 'operational', clientName: 'Sample Realty', area: 'NCR', mainId: null, lines,
  unknownPosition: [], commander: { kind: 'none' }, ...over,
})

export const orderLine = (employeeId: string, over: Partial<OrderLine> = {}): OrderLine => ({
  printNo: 1, employeeId, name: `Sample, ${employeeId}`, position: 'Supervisor', shift: 'DS', label: 'SPV', supervisorSince: '2024-01-05',
  positionSince: '2025-02-01', client: '1000.00', agency: null, amount: '1000.00', source: 'recorded', ...over,
})

export const orderSite = (id: string, lines: OrderLine[]): OrderSite => ({ detachmentId: id, name: `Site ${id}`, location: null, lines })
