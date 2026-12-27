// Shared by the Physics and Socca panels: pull a render from the laptop into a
// File the iPhone share sheet can save to Photos (iOS often ignores
// attachment downloads for video, so a download link alone isn't enough).
// A dropped connection (the phone switching to TikTok, a weak signal) picks up
// where it stopped rather than starting over.
export async function fetchVideoFile(url: string, name: string, onProgress: (percent: number) => void, signal?: AbortSignal): Promise<File> {
  const chunks: ArrayBuffer[] = []
  let received = 0
  let total = 0
  let type = 'video/mp4'
  let failures = 0
  for (;;) {
    const before = received
    try {
      const response = await fetch(url, { signal, headers: received ? { Range: `bytes=${received}-` } : {} })
      if (!response.ok) throw Object.assign(new Error((await response.json().catch(() => ({}))).error || 'Video unavailable. Refresh and try again.'), { final: true })
      const size = response.status === 206 ? Number(response.headers.get('Content-Range')?.split('/')[1]) : Number(response.headers.get('Content-Length'))
      if (received && (response.status !== 206 || size !== total)) throw Object.assign(new Error('This video changed during the transfer. Refresh and try again.'), { final: true })
      total = size || 0
      type = response.headers.get('Content-Type')?.split(';')[0] || type
      const reader = response.body?.getReader()
      if (!reader) { chunks.push(await response.arrayBuffer()); break }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value.slice().buffer as ArrayBuffer); received += value.byteLength
        if (total > 0) onProgress(Math.round(received / total * 100))
      }
      if (total && received < total) throw new Error('The connection dropped. Try again.')
      break
    } catch (e) {
      if (signal?.aborted || (e as { final?: boolean }).final) throw e
      // Without a known size there is no safe way to tell what is missing.
      failures = received > before ? 1 : failures + 1
      if (failures > 5 || (received && !total)) throw e
      await new Promise(resolve => setTimeout(resolve, failures * 1000))
      if (signal?.aborted) throw e
    }
  }
  const file = new File(chunks, name, { type })
  if (!navigator.canShare?.({ files: [file] })) throw new Error('This browser cannot share this video to Photos. Try opening Agent City in Safari on your iPhone, or use Download to Files.')
  return file
}
