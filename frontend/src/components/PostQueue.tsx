import { useCallback, useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { fetchVideoFile } from './saveVideo'
import { CopyButton } from './CopyButton'

// This week's clips from the tiktok repo's weekly loop (loop/queue/<week>/INBOX.md),
// in the loop's own posting order. Everything a post needs is one tap away:
// save the clip to Photos, copy the caption, copy the pinned comment. Nothing
// here posts or uploads; "Posted" is a phone-side checklist.

type Api = <T,>(path: string, init?: RequestInit) => Promise<T>
export type QueueItem = {
  id: string; slot: string; account: string; format: string; status: string; held: boolean
  caption: string; pinnedComment: string; song: string; watchFirst: string; qa: string
  bytes: number; version: string; url: string; done: boolean; soccaRendered?: boolean
}
export type QueueState = {
  configured: boolean; repo: string; week: string; currentWeek: string; stale: boolean; lastRun: { name: string; at: string } | null; schedulerError: string
  items: QueueItem[]; needsYou: { name: string; text: string }[]
  handles: Record<string, string>; missingHandles: string[]; report: string
}

const accountName = (account: string, handles: Record<string, string>) => handles[account] ? `@${handles[account]}` : account
/** Clips still to post with a file the phone can save (used for the nav badge). */
const readyCount = (state: QueueState | null) => state?.items.filter(item => !item.done && !item.held && item.url).length ?? 0

// The next clips are moved to the phone while the queue is open, so saving one is
// a single tap. Held in memory only (outside the component, so switching tabs
// keeps them) and dropped once posted.
const PREFETCH = 2
const files = new Map<string, File>()
const fileKey = (item: QueueItem) => `${item.id}|${item.version}`

export function PostQueue({ api, onAsk, onChange }: { api: Api; onAsk: (text: string, repo?: string) => void; onChange?: (state: QueueState) => void }) {
  const [state, setState] = useState<QueueState | null>(null)
  const [error, setError] = useState('')
  const [showDone, setShowDone] = useState(false)
  const [moving, setMoving] = useState<{ key: string; percent: number | null } | null>(null)
  const job = useRef<{ key: string; promise: Promise<File>; abort: AbortController } | null>(null)
  const failed = useRef(new Set<string>())
  const [wanted, setWanted] = useState<string | null>(null)
  const [captioned, setCaptioned] = useState<string | null>(null)
  const canShare = typeof navigator.share === 'function' && typeof navigator.canShare === 'function'

  const load = useCallback(async () => {
    try { const next = await api<QueueState>('/tiktok/queue'); setState(next); onChange?.(next); setError('') }
    catch (e) { setError((e as Error).message) }
  }, [api, onChange])
  useEffect(() => { void load() }, [load])

  /** One transfer at a time: asking for a different clip replaces the one running. */
  const transfer = useCallback((item: QueueItem): Promise<File> => {
    const key = fileKey(item)
    const have = files.get(key)
    if (have) return Promise.resolve(have)
    if (job.current?.key === key) return job.current.promise
    job.current?.abort.abort()
    const abort = new AbortController()
    setMoving({ key, percent: null })
    const promise = fetchVideoFile(`${item.url}&v=${encodeURIComponent(item.version)}`, `${item.id}.mp4`, percent => { if (job.current?.abort === abort) setMoving({ key, percent }) }, abort.signal)
      .then(file => { files.set(key, file); return file }, e => { if (!abort.signal.aborted) failed.current.add(key); throw e })
      .finally(() => { if (job.current?.abort === abort) { job.current = null; setMoving(null) } })
    job.current = { key, promise, abort }
    return promise
  }, [])
  useEffect(() => () => job.current?.abort.abort(), [])
  useEffect(() => {
    if (!state || !canShare || moving || job.current) return
    const open = state.items.filter(item => !item.done && item.url)
    const keep = new Set(open.map(fileKey))
    for (const key of files.keys()) if (!keep.has(key)) files.delete(key)
    const next = open.filter(item => !item.held).slice(0, PREFETCH).find(item => !files.has(fileKey(item)) && !failed.current.has(fileKey(item)))
    // A failed background transfer stays quiet; tapping Save tries again and shows why.
    if (next) transfer(next).catch(() => {})
  }, [state, canShare, moving, transfer])

  async function mark(item: QueueItem, done: boolean) {
    setState(current => current && { ...current, items: current.items.map(entry => entry.id === item.id ? { ...entry, done } : entry) })
    try { await api(`/tiktok/queue/${encodeURIComponent(item.id)}/done`, { method: 'POST', body: JSON.stringify({ done }) }); void load() }
    catch (e) { setError((e as Error).message); void load() }
  }
  /** Saving also copies the caption, so it can be pasted straight into TikTok. Not awaited: sharing needs the same tap. */
  function copyCaption(item: QueueItem) {
    if (!item.caption || !navigator.clipboard) return
    navigator.clipboard.writeText(item.caption).then(() => setCaptioned(item.id), () => setCaptioned(null))
  }
  async function save(item: QueueItem) {
    copyCaption(item)
    const have = files.get(fileKey(item))
    setError('')
    if (have) {
      try { await navigator.share({ files: [have] }) } catch (e) { if ((e as Error).name !== 'AbortError') setError((e as Error).message) }
      return
    }
    setWanted(item.id)
    try {
      const file = await transfer(item)
      if (navigator.userActivation?.isActive) {
        try { await navigator.share({ files: [file] }) } catch (e) { if (!['AbortError', 'NotAllowedError'].includes((e as Error).name)) throw e }
      }
    } catch (e) { if ((e as Error).name !== 'AbortError') setError((e as Error).message) } finally { setWanted(null) }
  }
  function saveLabel(item: QueueItem) {
    const key = fileKey(item)
    if (files.has(key)) return 'Save to Photos — ready'
    if (moving?.key === key) return moving.percent === null ? 'Connecting…' : `Transferring… ${moving.percent}%`
    return 'Save to Photos'
  }

  if (!state && !error) return <p className="muted" role="status">Reading this week’s posting queue…</p>
  if (state && !state.configured) return null
  const todo = state?.items.filter(item => !item.done) ?? []
  const done = state?.items.filter(item => item.done) ?? []
  const next = todo.find(item => !item.held && item.url)

  return <section className="post-queue" aria-label="Ready to post">
    <div className="videos-heading"><div><p className="eyebrow">READY TO POST{state?.week ? ` · ${state.week}` : ''}</p><h1>{state?.stale ? 'This week’s clips aren’t ready' : todo.length ? `${readyCount(state)} clips to post` : 'All caught up'}</h1></div><button onClick={() => void load()}>Refresh</button></div>
    <p className="muted">From the TikTok weekly loop, in its posting order. Saving a clip also copies its caption: paste it in TikTok, then pin the comment. Nothing here posts for you.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {state?.stale && <div className="post-banner">
      <strong>The weekly loop hasn’t produced {state.currentWeek}.</strong>
      <p>Below is the leftover queue from {state.week}; its slots are past, so post the best ones now or skip them.{state.lastRun ? ` Last successful run: ${new Date(state.lastRun.at).toLocaleString()}.` : ''}</p>
      {state.schedulerError && <pre className="post-log">{state.schedulerError}</pre>}
      <button type="button" className="text-button" onClick={() => onAsk(`The tiktok weekly loop didn't produce ${state.currentWeek}. Look at loop/state/launchd.err${state.lastRun ? `, loop/state/${state.lastRun.name}` : ''} and loop/install_schedule.sh and find out why the launchd job (com.tiktok-loop.weekly) failed${state.schedulerError ? ` (it logged: ${state.schedulerError.split('\n').pop()})` : ''}. Explain the cause and the fix before changing anything; don't run the loop or post anything.`, state.repo)}>Ask an agent why it didn’t run →</button>
    </div>}
    {!state?.stale && state?.schedulerError && <div className="post-banner"><strong>The weekly job logged an error</strong><pre className="post-log">{state.schedulerError}</pre></div>}
    {!!state?.missingHandles.length && <div className="post-banner">
      <strong>The loop can’t measure {state.missingHandles.join(' or ')} posts.</strong>
      <p>No handle is set for {state.missingHandles.map(name => `“${name}”`).join(', ')} in <code>tiktok/loop/config.json</code>, so the weekly report skips it and the planner can’t learn which formats work. Add the handle on the laptop once the account exists.</p>
      <button type="button" className="text-button" onClick={() => onAsk(`In the tiktok repo, the weekly loop's loop/config.json has an empty handle for: ${state.missingHandles.join(', ')}. Ask me for the handle, then set it and run \`loop.py measure\` to confirm the report picks it up.`, state.repo)}>Ask an agent to set it up →</button>
    </div>}
    {!!state?.needsYou.length && <div className="post-banner">
      <strong>Needs you</strong>
      <ul>{state.needsYou.map(need => <li key={need.name}><strong>{need.name}</strong>: {need.text}</li>)}</ul>
      <p className="muted">For a socca goal: open the Socca tab, pick both clips, trim and render it.</p>
    </div>}
    {next && <p className="post-next">{state?.stale ? 'Overdue' : 'Next up'}: <strong>{next.slot}</strong> · {accountName(next.account, state!.handles)} · {next.format}</p>}
    <div className="video-grid">{todo.map(item => <article key={item.id} className={`video-card post-card${item.held ? ' is-held' : ''}`}>
      <p className="eyebrow">{item.held ? 'ON HOLD' : item.slot.toUpperCase()} · {accountName(item.account, state!.handles)} · {item.format}</p>
      {item.url
        ? <video controls playsInline preload="none" src={item.url} aria-label={item.id} />
        : <p className="post-missing">Clip file missing from the queue.{item.account !== 'socca' ? ' Re-run `loop.py produce` on the laptop.' : item.soccaRendered ? ` It is rendered in socca/out; run \`loop.py socca --goals ${Number(/goal(\d+)$/.exec(item.id)?.[1] ?? 0)}\` to queue it.` : ' Render this goal in the Socca tab, then run `loop.py socca` to queue it.'}</p>}
      {item.held && <p className="muted">Held until the goal before it is posted.</p>}
      {item.song && <p className="post-song">🎵 {item.song}</p>}
      {item.watchFirst && <p className="post-song">Watch first: {item.watchFirst}</p>}
      <div className="post-copyblock"><p className="post-caption"><span className="muted">Caption: </span>{item.caption || <span className="muted">none yet</span>}</p><CopyButton label="Copy caption" text={item.caption} /></div>
      {item.pinnedComment && <div className="post-copyblock"><p><span className="muted">Pin: </span>{item.pinnedComment}</p><CopyButton label="Copy comment" text={item.pinnedComment} /></div>}
      {item.qa && <p className="muted">QA: {item.qa} · {(item.bytes / 1024 / 1024).toFixed(1)} MB · {item.status}</p>}
      <div className="video-actions">
        {item.url && canShare && <button className="primary" disabled={wanted !== null && !files.has(fileKey(item))} onClick={() => void save(item)}>{saveLabel(item)}</button>}
        {item.url && !canShare && <a href={`${item.url}&download=1`} download={`${item.id}.mp4`} onClick={() => copyCaption(item)}>Download</a>}
        <button onClick={() => void mark(item, true)}>Mark posted</button>
      </div>
      {captioned === item.id && <p className="post-captioned" role="status">Caption copied. Paste it when you post.</p>}
    </article>)}</div>
    {!!done.length && <details className="post-done" open={showDone} onToggle={event => setShowDone(event.currentTarget.open)}>
      <summary>{done.length} marked posted this week</summary>
      <ul>{done.map(item => <li key={item.id}>{item.id} <button type="button" className="text-button" onClick={() => void mark(item, false)}>Undo</button></li>)}</ul>
    </details>}
    {state?.report && <details className="post-report"><summary>Last weekly report</summary><div className="markdown"><Markdown remarkPlugins={[remarkGfm]}>{state.report}</Markdown></div>
      <button type="button" className="text-button" onClick={() => onAsk('Read tiktok/loop/state/report.md and this week\'s loop/queue INBOX.md. Which formats and caption styles are winning, and what one change should next week\'s plan make? Don\'t edit files yet; propose first.', state.repo)}>Ask an agent what to change →</button>
    </details>}
  </section>
}
