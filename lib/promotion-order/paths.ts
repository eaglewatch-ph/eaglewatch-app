// Addresses of the Promotion Order pages. Client-safe.
const BASE = '/dashboard/admin/materials/promotion-order'

export const promotionOrderPaths = {
  list: BASE,
  allOrders: `${BASE}?tab=orders`,
  make: (siteIds: readonly string[]) => (siteIds.length > 0 ? `${BASE}/make?sites=${siteIds.join(',')}` : `${BASE}/make`),
  site: (detachmentId: string) => `${BASE}/site/${detachmentId}`,
  order: (orderId: string) => `${BASE}/${orderId}`,
  orderPdf: (orderId: string) => `${BASE}/${orderId}/pdf`,
  /** `requestKey` of the save: all orders made in one go, with their cover sheet. */
  batchPdf: (requestKey: string) => `${BASE}/batch/${requestKey}/pdf`,
  file: (orderId: string, fileId: string) => `${BASE}/${orderId}/files/${fileId}`,
  signatories: '/dashboard/admin/settings/promotion-order',
  /** The orders that name one employee, on the Supervisor tab of the profile. */
  employeeOrders: (employeeId: string) => `/dashboard/admin/human-resources/employees/${employeeId}?tab=supervisor-profile#promotion-orders`,
}
