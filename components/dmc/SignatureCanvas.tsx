'use client'
import { useRef, useImperativeHandle, forwardRef } from 'react'

export type SignatureCanvasHandle = {
  toDataURL: () => string | null  // null if empty
  clear: () => void
  isEmpty: () => boolean
}

export const SignatureCanvas = forwardRef<SignatureCanvasHandle, { width?: number; height?: number }>(
  function SignatureCanvas({ width = 420, height = 160 }, ref) {
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const drawing = useRef(false)
    const dirty = useRef(false)

    useImperativeHandle(ref, () => ({
      toDataURL: () => (dirty.current ? canvasRef.current?.toDataURL('image/png') ?? null : null),
      clear: () => {
        const c = canvasRef.current
        const ctx = c?.getContext('2d')
        if (c && ctx) { ctx.clearRect(0, 0, c.width, c.height); dirty.current = false }
      },
      isEmpty: () => !dirty.current,
    }))

    const posOf = (e: React.PointerEvent) => {
      const c = canvasRef.current!
      const r = c.getBoundingClientRect()
      return {
        x: (e.clientX - r.left) * (c.width / r.width),
        y: (e.clientY - r.top) * (c.height / r.height),
      }
    }
    const down = (e: React.PointerEvent) => {
      drawing.current = true
      const { x, y } = posOf(e)
      const ctx = canvasRef.current!.getContext('2d')!
      ctx.beginPath(); ctx.moveTo(x, y)
      canvasRef.current!.setPointerCapture(e.pointerId)
    }
    const move = (e: React.PointerEvent) => {
      if (!drawing.current) return
      const { x, y } = posOf(e)
      const ctx = canvasRef.current!.getContext('2d')!
      ctx.lineTo(x, y); ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.strokeStyle = '#111'; ctx.stroke()
      dirty.current = true
    }
    const up = () => { drawing.current = false }

    return (
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerLeave={up}
        className="border border-zinc-300 rounded bg-white w-full max-w-[420px]"
        style={{ touchAction: 'none' }}
      />
    )
  },
)
