import 'server-only'
import { renderToBuffer } from '@react-pdf/renderer'
import type { DdoPrintGroup } from '@/lib/ddo/print-groups'
import DdoPdf, { BANNER_REF } from '@/lib/ddo/pdf/DdoPdf'
import { ddoImageDataUrl } from '@/lib/ddo/pdf/images'
import { resolveDdoPageSignatures } from '@/lib/signatures/resolve'

/** Resolve all images (flatten→data URL, memoized) then render the PDF to a Buffer.
 *  The banner is bundled; signatures come from the private bucket (lib/signatures). */
export async function renderDdoPdf(groups: DdoPrintGroup[]): Promise<Buffer> {
  const [banner, signatures] = await Promise.all([
    ddoImageDataUrl(BANNER_REF),
    resolveDdoPageSignatures(groups.flatMap((g) => g.pages)),
  ])
  const images: Record<string, string> = { ...signatures }
  if (banner) images[BANNER_REF] = banner
  return renderToBuffer(<DdoPdf groups={groups} images={images} />)
}
