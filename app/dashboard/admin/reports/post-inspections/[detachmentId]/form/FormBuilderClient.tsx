'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { ArrowDown, ArrowUp, MoreHorizontal, Trash2 } from 'lucide-react'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import type { CopySource, InspectionFormBundle } from '@/lib/post-inspections/load-form'
import {
  deleteSection, groupBySection, makeQuestion, moveQuestion, moveSection,
  renameSection, validateQuestions, type QuestionDraft,
} from '@/lib/post-inspections/form'
import InspectionFormRenderer from '@/components/post-inspections/InspectionFormRenderer'
import CopyFromDetachmentDialog from './CopyFromDetachmentDialog'
import PhonePreview from './PhonePreview'
import QuestionCard from './QuestionCard'
import {
  createInspectionDraft, discardInspectionDraft, publishInspectionDraft,
  renameInspectionTemplate, saveDraftQuestions,
} from './actions'

export default function FormBuilderClient({
  bundle, canEdit, copySources,
}: {
  bundle: InspectionFormBundle
  canEdit: boolean
  copySources: CopySource[]
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const draft = bundle.draft
  const published = bundle.published
  const editing = !!draft && canEdit
  const [questions, setQuestions] = useState<QuestionDraft[]>(
    draft ? draft.questions : published?.questions ?? [],
  )
  const [dirty, setDirty] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const errors = useMemo(() => validateQuestions(questions), [questions])

  const edit = (next: QuestionDraft[]) => { setQuestions(next); setDirty(true) }

  const run = (fn: () => Promise<{ ok?: true; error?: string }>, success: string) =>
    startTransition(async () => {
      const res = await fn()
      if (res?.error) toast.error(res.error)
      else { toast.success(success); setDirty(false); void safeRefresh() }
    })

  const detachmentId = bundle.detachment.id

  const toolbar = (
    <div className="flex flex-wrap items-center gap-2">
      {published && <Badge>v{published.version.version_no} published</Badge>}
      {draft && <Badge variant="outline" className="border-amber-400 text-amber-700">Draft v{draft.version.version_no}</Badge>}
      {!draft && published && canEdit && (
        <Button
          size="sm"
          variant="outline"
          className={TAP_MD}
          disabled={pending}
          onClick={() => run(() => createInspectionDraft(detachmentId, bundle.template!.id), 'Draft created — you are now editing a copy')}
        >
          Edit form
        </Button>
      )}
      {editing && (
        <>
          <Button
            size="sm"
            className={TAP_MD}
            disabled={pending || !dirty || errors.length > 0}
            onClick={() => run(
              () => saveDraftQuestions(detachmentId, draft!.version.id, questions, draft!.version.updated_at),
              'Draft saved',
            )}
          >
            Save draft
          </Button>
          <PublishButton
            pending={pending}
            disabled={errors.length > 0 || questions.length === 0}
            versionNo={draft!.version.version_no}
            questionCount={questions.length}
            onPublish={() => run(
              () => publishInspectionDraft(detachmentId, draft!.version.id, questions, draft!.version.updated_at),
              `v${draft!.version.version_no} published`,
            )}
          />
          {published && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="ghost" className={cn('text-destructive', TAP_MD)} disabled={pending}>Discard draft</Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Discard draft v{draft!.version.version_no}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Unpublished changes are deleted. The published v{published.version.version_no} stays live.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel className={TAP_MD}>Keep editing</AlertDialogCancel>
                  <AlertDialogAction
                    className={cn('bg-destructive text-destructive-foreground hover:bg-destructive/90', TAP_MD)}
                    onClick={() => run(() => discardInspectionDraft(detachmentId, draft!.version.id), 'Draft discarded')}
                  >
                    Discard
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </>
      )}
      {canEdit && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className={cn('ml-auto h-8 w-8', TAP_ICON_MD)} aria-label="More form actions">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setRenameOpen(true)}>Rename form…</DropdownMenuItem>
            <DropdownMenuItem
              disabled={copySources.length === 0}
              onSelect={() => setCopyOpen(true)}
            >
              Copy from detachment…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )

  const builderPane = editing ? (
    <BuilderPane questions={questions} canEdit={canEdit} pending={pending} onEdit={edit} errors={errors} />
  ) : (
    <div className="rounded-lg border bg-card p-4">
      <p className="mb-3 text-sm text-muted-foreground">
        {published
          ? `Published v${published.version.version_no} — read-only.${canEdit ? ' Use “Edit form” to start a new draft.' : ''}`
          : 'Read-only.'}
      </p>
      <InspectionFormRenderer questions={questions} values={{}} disabled />
    </div>
  )

  const previewPane = <PhonePreview name={bundle.template?.name ?? 'Post Inspection Form'} questions={questions} />

  return (
    <div className="space-y-4">
      {toolbar}
      {editing && errors.length > 0 && (
        <ul aria-live="polite" className="space-y-0.5 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-800">
          {errors.map((e) => <li key={e}>⚠ {e}</li>)}
        </ul>
      )}
      {/* Mobile: tabs. Desktop: side-by-side with sticky preview. */}
      <div className="lg:hidden">
        <Tabs defaultValue="builder">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="builder">Builder</TabsTrigger>
            <TabsTrigger value="preview">Phone preview</TabsTrigger>
          </TabsList>
          <TabsContent value="builder" className="mt-3">{builderPane}</TabsContent>
          <TabsContent value="preview" className="mt-3">{previewPane}</TabsContent>
        </Tabs>
      </div>
      <div className="hidden gap-6 lg:grid lg:grid-cols-[minmax(0,1fr),360px]">
        <div>{builderPane}</div>
        <div className="sticky top-4 self-start">{previewPane}</div>
      </div>
      <CopyFromDetachmentDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        detachmentId={detachmentId}
        copySources={copySources}
        hasDraftWithQuestions={!!draft && draft.questions.length > 0}
      />
      {bundle.template && (
        <RenameFormDialog
          open={renameOpen}
          onOpenChange={setRenameOpen}
          detachmentId={detachmentId}
          templateId={bundle.template.id}
          currentName={bundle.template.name}
          expectedUpdatedAt={bundle.template.updated_at}
        />
      )}
    </div>
  )
}

function RenameFormDialog({
  open, onOpenChange, detachmentId, templateId, currentName, expectedUpdatedAt,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  detachmentId: string
  templateId: string
  currentName: string
  expectedUpdatedAt: string
}) {
  const safeRefresh = useSafeRefresh()
  const [name, setName] = useState(currentName)
  const [pending, startTransition] = useTransition()

  const save = () => {
    startTransition(async () => {
      const res = await renameInspectionTemplate(detachmentId, templateId, name, expectedUpdatedAt)
      if (res?.error) toast.error(res.error)
      else {
        toast.success('Form renamed')
        onOpenChange(false)
        void safeRefresh()
      }
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) setName(currentName)
        onOpenChange(o)
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Rename form</DialogTitle>
        </DialogHeader>
        <Input
          className={TAP_MD}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Form name"
          aria-label="Form name"
          disabled={pending}
          onKeyDown={(e) => { if (e.key === 'Enter' && name.trim() && !pending) save() }}
        />
        <DialogFooter>
          <Button variant="ghost" className={TAP_MD} disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button className={TAP_MD} disabled={pending || !name.trim()} onClick={save}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BuilderPane({
  questions, canEdit, pending, onEdit, errors,
}: {
  questions: QuestionDraft[]
  canEdit: boolean
  pending: boolean
  onEdit: (next: QuestionDraft[]) => void
  errors: string[]
}) {
  const groups = groupBySection(questions)
  const duplicate = (q: QuestionDraft, index: number) => {
    const copy = { ...q, question_key: crypto.randomUUID(), label: q.label ? `${q.label} (copy)` : '' }
    onEdit([...questions.slice(0, index + 1), copy, ...questions.slice(index + 1)])
  }
  const addQuestionTo = (sectionLabel: string) => {
    const group = groups.find((g) => g.label === sectionLabel)
    const insertAfter = group ? group.items[group.items.length - 1].index : questions.length - 1
    onEdit([
      ...questions.slice(0, insertAfter + 1),
      makeQuestion(sectionLabel),
      ...questions.slice(insertAfter + 1),
    ])
  }
  return (
    <div className="space-y-4">
      {groups.map((group, gi) => (
        <div key={group.items[0]?.q.question_key ?? gi} className="rounded-lg border bg-card">
          <div className="flex items-center gap-1.5 border-b px-2.5 py-2">
            <Input
              className={cn('h-8 max-w-xs border-transparent bg-transparent px-1.5 text-sm font-semibold shadow-none focus-visible:border-input', TAP_MD)}
              value={group.label}
              placeholder="Section name"
              aria-label="Section name"
              disabled={!canEdit || pending}
              onChange={(e) => onEdit(renameSection(questions, group.label, e.target.value))}
            />
            <span className="text-xs text-muted-foreground">{group.items.length}</span>
            <div className="ml-auto flex items-center">
              <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={!canEdit || pending || gi === 0} aria-label="Move section up" onClick={() => onEdit(moveSection(questions, group.label, 'up'))}><ArrowUp className="h-3.5 w-3.5" /></Button>
              <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={!canEdit || pending || gi === groups.length - 1} aria-label="Move section down" onClick={() => onEdit(moveSection(questions, group.label, 'down'))}><ArrowDown className="h-3.5 w-3.5" /></Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button size="icon" variant="ghost" className={cn('h-7 w-7 text-destructive', TAP_ICON_MD)} disabled={!canEdit || pending} aria-label="Delete section"><Trash2 className="h-3.5 w-3.5" /></Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete “{group.label || 'this section'}”?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Removes the section and its {group.items.length} question{group.items.length === 1 ? '' : 's'} from the draft.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      className={cn('bg-destructive text-destructive-foreground hover:bg-destructive/90', TAP_MD)}
                      onClick={() => onEdit(deleteSection(questions, group.label))}
                    >
                      Delete section
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div>
          <div className="space-y-2 p-2.5">
            {group.items.map(({ q, index }, pos) => (
              <QuestionCard
                key={q.question_key}
                q={q}
                canEdit={canEdit && !pending}
                isFirst={pos === 0}
                isLast={pos === group.items.length - 1}
                onChange={(next) => onEdit(questions.map((x, i) => (i === index ? next : x)))}
                onMove={(dir) => onEdit(moveQuestion(questions, q.question_key, dir))}
                onDuplicate={() => duplicate(q, index)}
                onDelete={() => onEdit(questions.filter((_, i) => i !== index))}
              />
            ))}
            {canEdit && (
              <Button size="sm" variant="outline" className={TAP_MD} disabled={pending} onClick={() => addQuestionTo(group.label)}>
                + Add question
              </Button>
            )}
          </div>
        </div>
      ))}
      {canEdit && (
        <Button
          variant="outline"
          className={TAP_MD}
          disabled={pending}
          onClick={() => onEdit([...questions, makeQuestion(`Section ${groups.length + 1}`)])}
        >
          + Add section
        </Button>
      )}
      {questions.length === 0 && (
        <p className="text-sm text-muted-foreground">No questions yet — add a section to begin.</p>
      )}
      {errors.length > 0 && <span className="sr-only">{errors.length} validation issues</span>}
    </div>
  )
}

function PublishButton({
  pending, disabled, versionNo, questionCount, onPublish,
}: {
  pending: boolean
  disabled: boolean
  versionNo: number
  questionCount: number
  onPublish: () => void
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="sm" variant="default" className={TAP_MD} disabled={pending || disabled}>Publish</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Publish v{versionNo}?</AlertDialogTitle>
          <AlertDialogDescription>
            {questionCount} question{questionCount === 1 ? '' : 's'} go live. Supervisors file on
            this version from now on; it can’t be edited afterwards (editing creates a new draft).
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_MD}>Not yet</AlertDialogCancel>
          <AlertDialogAction className={TAP_MD} onClick={onPublish}>Publish v{versionNo}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
