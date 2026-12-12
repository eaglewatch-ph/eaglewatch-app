import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { WorkExperienceImportClient } from './WorkExperienceImportClient'

export const metadata = { title: 'Work Experience Import' }


// Gate is inherited from the parent deployment layout.tsx which calls
// requireAdminSection('deployment'). No per-page gate needed here.

export default function WorkExperienceImportPage() {
  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-6')}>
      <div className="space-y-1">
        <h1 className="text-2xl font-bold">Import Work Experience</h1>
        <p className="text-sm text-muted-foreground">
          Bulk-load past employment records from a CSV file. Once imported, the{' '}
          <strong>Experience</strong> fit factor will start influencing candidate rankings in
          the Roster Builder.
        </p>
      </div>

      {/* Expected column hint */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Expected CSV columns</CardTitle>
          <p className="text-xs text-muted-foreground">Order flexible — header row required.</p>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto rounded-b-lg">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Column</TableHead>
                  <TableHead>Required</TableHead>
                  <TableHead className="pr-4">Notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">guard_code</TableCell>
                  <TableCell className="text-xs text-muted-foreground">One of these two</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">Used for matching first</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">full_name</TableCell>
                  <TableCell className="text-xs text-muted-foreground">Or guard_code</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">Fallback if guard_code not found</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">employer_name</TableCell>
                  <TableCell className="text-xs text-muted-foreground">Yes</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">Company / agency name</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">position_title</TableCell>
                  <TableCell className="text-xs text-muted-foreground">No</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">e.g. Security Guard, Team Leader</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">start_date</TableCell>
                  <TableCell className="text-xs text-muted-foreground">No</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">YYYY-MM-DD format</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">end_date</TableCell>
                  <TableCell className="text-xs text-muted-foreground">No</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">YYYY-MM-DD; leave blank if still ongoing</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="pl-4 font-mono text-xs">is_security_related</TableCell>
                  <TableCell className="text-xs text-muted-foreground">No (defaults to &ldquo;no&rdquo;)</TableCell>
                  <TableCell className="pr-4 text-xs text-muted-foreground">yes / no · true / false · 1 / 0 (blank = no)</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
          <p className="px-4 pb-4 pt-3 text-xs text-muted-foreground">
            Only security-related months count toward the Experience fit score. Quoted fields with commas are supported.
            Re-importing the same file creates duplicate records — check the employee profile before re-uploading.
          </p>
        </CardContent>
      </Card>

      <WorkExperienceImportClient />
    </div>
  )
}
