import { redirect } from 'next/navigation'

export const metadata = { title: 'Materials' }


export default function MaterialsIndex() {
  redirect('/dashboard/admin/materials/duty-detail-order')
}
