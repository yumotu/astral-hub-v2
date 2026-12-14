import React, { useEffect, useRef } from 'react'

export const PaParticles: React.FC<{ size?: number }> = ({ size = 28 }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    canvas.width = size * dpr
    canvas.height = size * dpr
    ctx.scale(dpr, dpr)

    let raf = 0
    const dots = Array.from({ length: 14 }, (_, i) => ({
      angle: (Math.PI * 2 * i) / 14,
      radius: size * 0.28 + (i % 3) * 1.4,
      speed: 0.014 + (i % 4) * 0.004,
      r: 1.1 + (i % 2) * 0.5,
    }))

    const render = (t: number) => {
      ctx.clearRect(0, 0, size, size)
      const cx = size / 2
      const cy = size / 2
      const pulse = 1 + Math.sin(t * 0.0024) * 0.08

      dots.forEach((d, idx) => {
        d.angle += d.speed
        const x = cx + Math.cos(d.angle) * d.radius * pulse
        const y = cy + Math.sin(d.angle) * d.radius * pulse
        ctx.beginPath()
        ctx.arc(x, y, d.r, 0, Math.PI * 2)
        ctx.fillStyle =
          idx % 3 === 0 ? 'rgba(28,27,24,0.85)' : 'rgba(110,107,100,0.55)'
        ctx.fill()
      })
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        raf = requestAnimationFrame(render)
    }

    raf = requestAnimationFrame(render)
    return () => cancelAnimationFrame(raf)
  }, [size])

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      className="shrink-0 rounded-full"
      aria-hidden="true"
    />
  )
}
