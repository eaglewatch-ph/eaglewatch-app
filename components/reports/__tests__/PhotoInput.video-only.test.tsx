import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import PhotoInput from '../PhotoInput'

// A photo handed to a video-only picker must be refused with a clear message,
// not compressed to a JPEG and uploaded into the `videos` bucket.
vi.mock('@/lib/compress-image', () => ({ compressImage: vi.fn(async (f: File) => f) }))
import { compressImage } from '@/lib/compress-image'

// jsdom has no DataTransfer; PhotoInput uses it to copy the processed files back into the input.
vi.stubGlobal('DataTransfer', class { items = { add: () => {} }; files = [] })

afterEach(() => { cleanup(); vi.clearAllMocks() })

const pick = (container: HTMLElement, files: File[]) => {
  const input = container.querySelector('input[type=file]') as HTMLInputElement
  // writable, so PhotoInput can assign the processed list back to input.files
  Object.defineProperty(input, 'files', { value: files, writable: true, configurable: true })
  fireEvent.change(input)
}
const jpeg = () => new File([new Uint8Array(10)], 'IMG_1.jpg', { type: 'image/jpeg' })
const mov = () => new File([new Uint8Array(10)], 'clip.mov', { type: 'video/quicktime' })

describe('PhotoInput accept="video/*"', () => {
  it('refuses an image: message shown, nothing compressed, nothing emitted', async () => {
    const onFilesSelected = vi.fn()
    const { container } = render(<PhotoInput accept="video/*" capture={undefined} onFilesSelected={onFilesSelected} />)
    pick(container, [jpeg()])
    expect(await screen.findByText(/isn't a video we accept/i)).toBeInTheDocument()
    expect(compressImage).not.toHaveBeenCalled()
    expect(onFilesSelected).toHaveBeenCalledWith([])
  })

  it('refuses a mixed selection that contains an image', async () => {
    const onFilesSelected = vi.fn()
    const { container } = render(<PhotoInput accept="video/*" capture={undefined} multiple onFilesSelected={onFilesSelected} />)
    pick(container, [mov(), jpeg()])
    expect(await screen.findByText(/isn't a video we accept/i)).toBeInTheDocument()
    expect(onFilesSelected).toHaveBeenCalledWith([])
  })

  it('passes an accepted video through', async () => {
    const onFilesSelected = vi.fn()
    const { container } = render(<PhotoInput accept="video/*" capture={undefined} onFilesSelected={onFilesSelected} />)
    pick(container, [mov()])
    await waitFor(() => expect(onFilesSelected).toHaveBeenCalled())
    expect(onFilesSelected.mock.calls[0][0]).toHaveLength(1)
    expect(screen.queryByText(/isn't a video we accept/i)).toBeNull()
  })

  it('leaves a photo picker alone (images still reach the compressor)', async () => {
    const onFilesSelected = vi.fn()
    const { container } = render(<PhotoInput accept="image/*" onFilesSelected={onFilesSelected} />)
    pick(container, [jpeg()])
    await waitFor(() => expect(onFilesSelected).toHaveBeenCalled())
    expect(compressImage).toHaveBeenCalledTimes(1)
  })
})
