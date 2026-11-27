/**
 * Shrink a receipt photo in the browser before it leaves the device:
 * longest side ≤ 1568 px (Anthropic's recommended max), JPEG at 85%.
 * Re-encoding through a canvas also DROPS EXIF metadata such as GPS location.
 * Returns raw base64 (no "data:" prefix) for the extractReceipt action.
 */
export const MAX_SIDE = 1568

export async function shrinkPhoto(file: File): Promise<{ base64: string; mediaType: 'image/jpeg'; bytes: number }> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error("This browser can't read that photo format. Try a JPEG or PNG (or a screenshot of it).")
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  const w = Math.max(1, Math.round(bitmap.width * scale))
  const h = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not process the photo.')
  ctx.fillStyle = '#ffffff' // transparent PNGs → white, not black
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.85))
  if (!blob) throw new Error('Could not process the photo.')
  const buf = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
  return { base64: btoa(bin), mediaType: 'image/jpeg', bytes: buf.length }
}
