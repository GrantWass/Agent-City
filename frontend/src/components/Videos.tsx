import { useEffect, useRef, useState } from 'react'
import { PickerDialog } from './PickerDialog'
import { fetchVideoFile } from './saveVideo'
import { CaptionBlock } from './CopyButton'
import { PostQueue } from './PostQueue'
import type { QueueState } from './PostQueue'

type Reference = { name: string; label: string; url: string }
type Video = { caption?: string; references?: Reference[]; title: string; purpose: string; detail: string; labelSource: string; version: string; source: string; project: string; name: string; file: string; bytes: number; updatedAt: string; url: string }
/** Backups and side-by-sides in the tiktok repo's out folder share names with the clips to post. */
const notForPosting = (video: Video) => video.source !== 'tiktok' ? '' : video.file.startsWith('replaced-') ? 'OLD VERSION · DON’T POST' : video.file.startsWith('looks-') ? 'STYLE SAMPLE · DON’T POST' : video.file.startsWith('review-') ? 'COMPARISON · DON’T POST' : ''
export function Videos({ api, onAsk, onQueue }: { api: <T,>(path: string, init?: RequestInit) => Promise<T>; onAsk: (text: string, project?: string) => void; onQueue?: (state: QueueState) => void }) {
  const [deleteTarget, setDeleteTarget] = useState<Video | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [filter, setFilter] = useState('all')
  const [comparing, setComparing] = useState<string | null>(null)
  const [videos, setVideos] = useState<Video[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [progress, setProgress] = useState<number | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState('')
  const canShareFiles = typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
  const [prepared, setPrepared] = useState<{ url: string; file: File } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    async function refresh() {
      try {
        const response = await fetch('/api/videos', { signal: controller.signal })
        if (!response.ok) throw new Error('Could not load videos. Check your laptop connection.')
        const result = await response.json()
        setVideos(result.videos); setError('')
      } catch (e) { if (!controller.signal.aborted) setError((e as Error).message) }
      finally { if (!controller.signal.aborted) setLoading(false) }
    }
    void refresh()
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 15000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [revision])
  async function remove() {
    if (!deleteTarget || deleting) return
    setDeleting(true); setDeleteError('')
    try {
      const response = await fetch(deleteTarget.url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: deleteTarget.version }) })
      if (!response.ok) throw new Error((await response.json()).error || 'Could not delete video.')
      setVideos(current => current.filter(video => video.url !== deleteTarget.url))
      if (prepared?.url === deleteTarget.url) setPrepared(null)
      setDeleteTarget(null); setRevision(value => value + 1)
    } catch (e) { setDeleteError((e as Error).message) }
    finally { setDeleting(false) }
  }
  async function prepare(video: Video) {
    setBusy(video.url); setPrepared(null); setError(''); setSaveNotice(''); setProgress(null)
    try {
      const file = await fetchVideoFile(`${video.url}&version=${encodeURIComponent(video.version)}`, video.name, setProgress)
      setPrepared({ url: video.url, file })
      // A quick fetch may preserve the tap; otherwise use a fresh tap to open iOS sharing.
      if (navigator.userActivation?.isActive) {
        try {
          await navigator.share({ files: [file] })
          setSaveNotice('Share sheet closed. If you chose Save Video, check Photos for your video.')
        } catch (e) {
          if (!['AbortError', 'NotAllowedError'].includes((e as Error).name)) throw e
        }
      }
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(null) }
  }
  async function share() {
    if (!prepared) return
    try { setError(''); setSaveNotice(''); await navigator.share({ files: [prepared.file] }); setSaveNotice('Share sheet closed. If you chose Save Video, check Photos for your video.') }
    catch (e) { if ((e as Error).name !== 'AbortError') setError((e as Error).message) }
  }
  return <section className="videos-view" aria-label="Videos">
    <PostQueue api={api} onAsk={onAsk} onChange={onQueue} />
    <div className="videos-heading"><div><p className="eyebrow">YOUR VIDEOS</p><h1>From laptop to phone</h1></div><button onClick={() => setRevision(value => value + 1)}>Refresh</button></div>
    <p className="muted">Socca, TikTok, and videos from your projects’ out folders appear here automatically. Keep your laptop connected.</p>
    <p className="muted">Tap Save to Photos, then choose Save Video in the iPhone share sheet. If the video needs time to load, tap again when it’s ready.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {saveNotice && <p role="status">{saveNotice}</p>}
    {loading && <p role="status">Loading videos…</p>}
    {!loading && !videos.length && !error && <p>No videos yet. Render a Socca video, or add a project with videos in its out folder.</p>}
    <label>Project <select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">All projects</option>{Array.from(new Map(videos.map(video => [video.source, video.project]))).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
    <div className="video-grid">{videos.filter(video => filter === 'all' || video.source === filter).map(video => <article className={`video-card${comparing === video.url ? ' comparing' : ''}`} key={video.url}>
      {comparing === video.url && video.references?.length
        ? <Compare video={video} references={video.references} />
        : <video controls playsInline preload="none" poster={`${video.url.replace("/file?", "/thumbnail?")}&version=${encodeURIComponent(video.version)}`} src={video.url} aria-label={video.title} />}
      {!!video.references?.length && <button className="video-compare-toggle" onClick={() => setComparing(current => current === video.url ? null : video.url)}>{comparing === video.url ? 'Hide reference' : 'Compare with reference'}</button>}
      <p className="eyebrow">{notForPosting(video) || video.purpose}</p><h2>{video.title}</h2>{notForPosting(video) && <p className="post-song">The clips to post, with their captions, are under Ready to post at the top.</p>}<p>{video.detail}</p><p className="muted">{video.file} · {video.labelSource}</p><p className="muted">{video.project} · {(video.bytes / 1024 / 1024).toFixed(1)} MB · {new Date(video.updatedAt).toLocaleDateString()}</p>
      {!notForPosting(video) && <CaptionBlock caption={video.caption} />}
      <div className="video-save">
        {canShareFiles ? <>
          <button className="primary video-save-button" disabled={busy !== null || deleting} onClick={() => void (prepared?.url === video.url ? share() : prepare(video))}>
            {busy === video.url ? (progress === null ? 'Connecting…' : `Transferring… ${progress}%`) : prepared?.url === video.url ? 'Save to Photos — ready' : 'Save to Photos'}
          </button>
          <p className="muted" role="status">{busy === video.url ? 'Getting your video from your computer. Keep this screen open.' : prepared?.url === video.url ? 'Tap above, then choose Save Video in the share sheet.' : 'Choose Save Video in the share sheet to add it to Photos.'}</p>
        </> : <p className="muted">To save to Photos, open Agent City in Safari on your iPhone. File sharing isn’t available in this browser.</p>}
      </div>
      <details className="video-more"><summary>More options</summary>
      <div className="video-actions"><a href={`${video.url}&download=1`} download={video.name}>Download to Files</a><a href={video.url} target="_blank" rel="noreferrer">Open video</a>
        <button disabled={busy !== null || deleting} onClick={() => { setDeleteTarget(video); setDeleteError('') }}>Delete from computer</button>
      </div>
      </details>
    </article>)}</div>
    {deleteTarget && <PickerDialog title="Delete video from computer?" onClose={() => { if (!deleting) setDeleteTarget(null) }}>
      <p><strong>{deleteTarget.title}</strong></p><p>{deleteTarget.project} / {deleteTarget.file}</p>
      <p>This permanently deletes this video from your computer and frees {(deleteTarget.bytes / 1024 / 1024).toFixed(1)} MB. Download a copy first if you want to keep it. Captions and source footage stay on your computer.</p>
      {deleteError && <p className="error" role="alert">{deleteError}</p>}
      <div className="video-actions"><button disabled={deleting} onClick={() => setDeleteTarget(null)}>Cancel</button><button disabled={deleting} onClick={() => void remove()}>{deleting ? 'Deleting…' : 'Permanently delete video'}</button></div>
    </PickerDialog>}
  </section>
}

function Compare({ video, references }: { video: Video; references: Reference[] }) {
  const [pick, setPick] = useState(references[0].url)
  const ours = useRef<HTMLVideoElement>(null)
  const theirs = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const reference = references.find(r => r.url === pick) ?? references[0]
  const both = () => [ours.current, theirs.current].filter((v): v is HTMLVideoElement => !!v)
  async function toggle() {
    if (playing) { both().forEach(v => v.pause()); setPlaying(false); return }
    try { await Promise.all(both().map(v => v.play())); setPlaying(true) } catch { setPlaying(false) }
  }
  function restart() { both().forEach(v => { v.currentTime = 0 }) }
  return <div className="video-compare">
    {references.length > 1 && <label>Reference <select value={reference.url} onChange={event => { setPick(event.target.value); setPlaying(false) }}>{references.map(r => <option key={r.url} value={r.url}>{r.label} ({r.name.replace(/\.mp4$/, '')})</option>)}</select></label>}
    <div className="video-compare-pair">
      <figure><video ref={ours} controls playsInline loop preload="metadata" src={`${video.url}#t=0.1`} aria-label={`Ours: ${video.title}`} onPause={() => setPlaying(false)} /><figcaption>Ours</figcaption></figure>
      <figure><video key={reference.url} ref={theirs} controls playsInline muted loop preload="metadata" src={`${reference.url}#t=0.1`} aria-label={`Reference: ${reference.label}`} /><figcaption>{reference.label} · muted, unmute in its controls</figcaption></figure>
    </div>
    <div className="video-actions"><button className="primary" onClick={() => void toggle()}>{playing ? 'Pause both' : 'Play both'}</button><button onClick={restart}>Restart both</button></div>
  </div>
}
