import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import IncompleteList from './IncompleteList'
import type { IncompletePerson } from './incomplete'

/** `people` null = a read failed. */
export default function IncompleteTab({ people, canEdit }: { people: IncompletePerson[] | null; canEdit: boolean }) {
  if (!people) return <LoadFailedAlert what="the incomplete records" />
  return <IncompleteList people={people} canEdit={canEdit} />
}
