import { useEffect, useState } from 'react'

// Canvas encoders may wrap the lossy frame with a color profile.
function neutralWebp(data: string) {
  if (!data.startsWith('data:image/webp;base64,')) return ''
  const raw = atob(data.split(',')[1])
  for (let pos = 12; pos + 8 <= raw.length; ) {
    const length =
      raw.charCodeAt(pos + 4) +
      raw.charCodeAt(pos + 5) * 256 +
      raw.charCodeAt(pos + 6) * 65536 +
      raw.charCodeAt(pos + 7) * 16777216
    const end = pos + 8 + length + (length % 2)
    if (end > raw.length) return ''
    if (raw.slice(pos, pos + 4) === 'VP8 ') {
      const size = 4 + end - pos
      if (size + 8 > 307200) return ''
      return btoa(
        'RIFF' +
          String.fromCharCode(size & 255, (size >> 8) & 255, (size >> 16) & 255, 0) +
          'WEBP' +
          raw.slice(pos, end),
      )
    }
    pos = end
  }
  return ''
}

export function AdminPhoto({ onChange, imported }: { onChange: (photo: string) => void; imported?: File }) {
  const [file, setFile] = useState<File | undefined>(imported)
  const [image, setImage] = useState<ImageBitmap>()
  const [zoom, setZoom] = useState(100)
  const [x, setX] = useState(50)
  const [y, setY] = useState(50)
  const [error, setError] = useState('')
  function resetCrop() {
    setZoom(100)
    setX(50)
    setY(50)
  }

  function position(axis: 'x' | 'y', value: number) {
    if (!image) return
    // At 100% the square already spans the short side. Make room without adding borders.
    const length = axis === 'x' ? image.width : image.height
    if (zoom === 100 && length === Math.min(image.width, image.height)) setZoom(125)
    if (axis === 'x') setX(value)
    else setY(value)
  }

  useEffect(() => {
    if (!file) return
    let cancelled = false
    let bitmap: ImageBitmap | undefined
    resetCrop()
    setImage(undefined)
    onChange('')
    setError('')
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 32 * 1024 * 1024) {
      setError('請選擇 32 MiB 以內的 JPEG、PNG 或 WebP。')
      return
    }
    void createImageBitmap(file)
      .then((value) => {
        if (cancelled || value.width * value.height > 40000000) {
          value.close()
          if (!cancelled) setError('圖片超過 4,000 萬像素。')
          return
        }
        bitmap = value
        setImage(value)
      })
      .catch(() => {
        if (!cancelled) setError('無法讀取圖片。')
      })
    return () => {
      cancelled = true
      bitmap?.close()
    }
  }, [file, onChange])
  useEffect(() => {
    if (!image) return
    const side = (Math.min(image.width, image.height) * 100) / zoom
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = Math.max(1, Math.min(1024, Math.floor(side)))
    const ctx = canvas.getContext('2d', { alpha: false })!
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(
      image,
      ((image.width - side) * x) / 100,
      ((image.height - side) * y) / 100,
      side,
      side,
      0,
      0,
      canvas.width,
      canvas.height,
    )
    const data = canvas.toDataURL('image/webp', 0.82)
    const valid = neutralWebp(data)
    setError(valid ? '' : '無法輸出 300 KiB 以內的 WebP，請更換圖片或調整裁切。')
    onChange(valid)
  }, [image, x, y, zoom, onChange])
  return (
    <>
      {!imported && (
        <label>
          選擇圖片
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={(e) => setFile(e.target.files?.[0])}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {image && (
        <>
          <label>
            放大 {zoom}%
            <input
              type="range"
              min="100"
              max="300"
              value={zoom}
              onChange={(e) => {
                const next = +e.target.value
                setZoom(next)
                if (next === 100) {
                  if (image.width <= image.height) setX(50)
                  if (image.height <= image.width) setY(50)
                }
              }}
            />
          </label>
          <label>
            左右位置 {x}%
            <input type="range" value={x} onChange={(e) => position('x', +e.target.value)} />
          </label>
          <label>
            上下位置 {y}%
            <input type="range" value={y} onChange={(e) => position('y', +e.target.value)} />
          </label>
          {zoom === 100 && <p>若裁切框已貼齊兩側，移動時會自動放大至 125%。</p>}
          <button type="button" onClick={resetCrop}>
            重設裁切
          </button>
        </>
      )}
    </>
  )
}
