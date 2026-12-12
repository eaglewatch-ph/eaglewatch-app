import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/auth';
import { todayInPht } from '@/lib/dar/pht-time';
import { detachmentNameForTitle } from '@/lib/page-titles'

export async function generateMetadata({ params }: { params: Promise<{ detachment_id: string }> }) {
  const { detachment_id } = await params
  const name = await detachmentNameForTitle(detachment_id)
  return { title: name ? `DAR — ${name}` : 'DAR' }
}


export default async function PickDate({ params }: { params: Promise<{ detachment_id: string }> }) {
  await requireAdmin();
  const { detachment_id } = await params;
  const today = todayInPht();
  redirect(`/dashboard/admin/manhour/dar/${detachment_id}/${today}`);
}
