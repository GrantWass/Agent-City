import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchVideoFile } from './saveVideo'
import { CaptionBlock } from './CopyButton'
import { SoccaCompare } from './SoccaCompare'
import type { CompareState } from './SoccaCompare'

// Phone panel for socca's goal comparison: pick each player's clip, trim it
// with your thumb, pick the freeze frame, render on the laptop, save to
// Photos. All the work (search, download, encode) runs in socca on the
// laptop; this page only drives it, and can be closed or reloaded mid-job.

type Api = <T,>(path: string, init?: RequestInit) => Promise<T>
type Clip = {
  player: string; display: string; color: string; exists: boolean; src: string; scrub: string; url: string; trim: string; freeze: number | null
  in: number; out: number; meta: string; opponent: string; competition: string; date: string; minute: string; listed: boolean
}
type Goal = { n: number; clips: Clip[]; ready: boolean; output: string; size: string; caption?: string }
type State = { selection: string[]; goals: Goal[]; paired: number; jobs?: Record<string, string>; posted?: number }
type Candidate = { url: string; title: string; duration: number | null; uploader: string; thumbnail: string; note: string }
type Job = { status: string; message: string; result: Record<string, unknown> | null; error: string | null; cancelled?: boolean }
type Running = Record<string, { id: string; message: string; error?: string }>

const media = (p: string, version = '') => `/api/socca/media?path=${encodeURIComponent(p)}${version ? `&v=${encodeURIComponent(version)}` : ''}`
const secs = (t: number) => `${t.toFixed(1)}s`
const len = (d: number | null) => d ? `${Math.floor(d / 60)}:${String(Math.round(d % 60)).padStart(2, '0')}` : ''
const GOAL_KEY = 'socca-goal'

// Jobs live in socca on the laptop. The page polls them, and after a reload
// (iOS Safari drops background tabs) picks running ones back up from state.
function useJobs(api: Api, onDone: () => void) {
  const [jobs, setJobs] = useState<Running>({})
  const timers = useRef<Record<string, number>>({})
  const watching = useRef<Record<string, string>>({})
  useEffect(() => () => { Object.values(timers.current).forEach(t => window.clearTimeout(t)) }, [])
  const track = useCallback((key: string, id: string | null, done?: (job: Job) => void) => {
    if (!id) { onDone(); return }
    if (watching.current[key] === id) return
    watching.current[key] = id
    window.clearTimeout(timers.current[key])
    setJobs(current => ({ ...current, [key]: { id, message: 'Starting…' } }))
    const poll = async () => {
      try {
        const job = await api<Job>(`/socca/job/${id}`)
        if (job.status === 'running') {
          setJobs(current => ({ ...current, [key]: { id, message: job.message || 'Working…' } }))
          timers.current[key] = window.setTimeout(poll, 1500)
          return
        }
        delete watching.current[key]
        const error = job.cancelled ? '' : job.error || ''
        setJobs(current => { const next = { ...current }; if (error) next[key] = { id, message: '', error }; else delete next[key]; return next })
        if (!error && !job.cancelled) done?.(job)
        onDone()
      } catch (e) {
        delete watching.current[key]
        setJobs(current => ({ ...current, [key]: { id, message: '', error: (e as Error).message } }))
      }
    }
    timers.current[key] = window.setTimeout(poll, 700)
  }, [api, onDone])
  const cancel = useCallback(async (key: string) => {
    const id = watching.current[key]
    if (id) await api('/socca/cancel', { method: 'POST', body: JSON.stringify({ id }) }).catch(() => {})
  }, [api])
  return { jobs, track, cancel }
}

function JobLine({ job, onCancel }: { job?: Running[string]; onCancel: () => void }) {
  if (!job) return null
  if (job.error) return <p className="error" role="alert">{job.error}</p>
  return <p className="socca-job" role="status"><span className="socca-spinner" aria-hidden="true" />{job.message}<button type="button" className="text-button" onClick={onCancel}>Cancel</button></p>
}

function Trimmer({ clip, n, api, onSaved }: { clip: Clip; n: number; api: Api; onSaved: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [start, setStart] = useState(clip.in)
  const [end, setEnd] = useState(clip.out)
  const [now, setNow] = useState(clip.in)
  const [freeze, setFreeze] = useState<number | null>(clip.freeze)
  const [status, setStatus] = useState('')
  const stopAt = useRef<number | null>(null)
  // saves go out one at a time, so "set end, then set freeze" can't race
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  useEffect(() => { setStart(clip.in); setEnd(clip.out) }, [clip.in, clip.out])
  useEffect(() => { setFreeze(clip.freeze) }, [clip.freeze])
  const duration = () => video.current?.duration || Infinity
  const send = (path: string, body: object, done: string) => {
    setStatus('Saving…')
    queue.current = queue.current.then(() => api(path, { method: 'POST', body: JSON.stringify({ n, player: clip.player, ...body }) }))
      .then(() => { setStatus(done); onSaved() }, err => setStatus((err as Error).message))
    return queue.current
  }
  // every tap saves: a render always uses what's on screen
  const saveTrim = (s: number, e: number) => {
    setStart(s); setEnd(e)
    if (freeze !== null && (freeze < s || freeze > e)) setFreeze(null)   // the laptop drops it too
    void send('/socca/trim', { in: Number(s.toFixed(2)), out: Number(e.toFixed(2)) }, 'Trim saved')
  }
  const markStart = () => {
    const s = now
    const e = s >= end - 1 ? Math.min(duration(), s + Math.max(3, end - start)) : end
    saveTrim(s, e)
  }
  const markEnd = () => {
    const e = now
    const s = e <= start + 1 ? Math.max(0, e - Math.max(3, end - start)) : start
    saveTrim(s, e)
  }
  const markFreeze = (t: number | null) => {
    setFreeze(t)
    void send('/socca/freeze', { t: t === null ? null : Number(t.toFixed(2)) }, t === null ? 'Freezes on the last frame' : 'Freeze frame saved')
  }
  const seek = (t: number) => { const v = video.current; if (v) { v.pause(); v.currentTime = t } }
  const nudge = (d: number) => { const v = video.current; if (v) seek(Math.max(0, Math.min(v.duration || 1e9, v.currentTime + d))) }
  const preview = () => { const v = video.current; if (!v) return; v.currentTime = start; stopAt.current = end; void v.play() }
  const inTrim = now >= start && now <= end
  return <div className="socca-trim">
    <video ref={video} src={media(clip.scrub || clip.src)} playsInline controls preload="metadata"
      onLoadedMetadata={e => { if (clip.in > 0) e.currentTarget.currentTime = clip.in }}
      onTimeUpdate={e => { const t = e.currentTarget.currentTime; setNow(t); if (stopAt.current !== null && t >= stopAt.current) { e.currentTarget.pause(); stopAt.current = null } }} />
    <div className="socca-now" aria-live="off">{secs(now)}</div>
    <div className="socca-nudge" role="group" aria-label="Step through the video">
      <button type="button" onClick={() => nudge(-1)}>−1s</button><button type="button" onClick={() => nudge(-0.2)}>−0.2s</button>
      <button type="button" onClick={() => nudge(0.2)}>+0.2s</button><button type="button" onClick={() => nudge(1)}>+1s</button>
    </div>
    <div className="socca-marks">
      <button type="button" className="socca-mark" onClick={markStart}>Set start<strong>{secs(start)}</strong></button>
      <button type="button" className="socca-mark" onClick={markEnd}>Set end<strong>{secs(end)}</strong></button>
    </div>
    <button type="button" className="socca-mark socca-freeze-button" disabled={!inTrim} onClick={() => markFreeze(now)}>
      Set freeze frame<strong>{freeze === null ? 'last frame' : secs(freeze)}</strong>
    </button>
    <p className="muted socca-hint">{inTrim ? 'Shown dimmed while the other clip plays, and held at the end. Pick the moment the ball goes in.' : 'Move inside the trim to pick a freeze frame.'}</p>
    {freeze !== null && <div className="socca-links"><button type="button" className="text-button" onClick={() => seek(freeze)}>Show freeze frame</button><button type="button" className="text-button" onClick={() => markFreeze(null)}>Use last frame</button></div>}
    <div className="socca-row">
      <button type="button" onClick={preview}>▶ Play trim ({secs(end - start)})</button>
      {clip.trim !== 'manual' && <button type="button" className="primary" onClick={() => saveTrim(start, end)}>Keep this trim</button>}
    </div>
    <p className="muted socca-hint" role="status">{status || (clip.trim === 'manual' ? 'Your trim is saved; the weekly run leaves it alone.' : 'Suggested trim: tap Keep this trim, or set your own.')}</p>
    {!clip.scrub && <p className="muted socca-hint">Playing the full-size download. If scrubbing is slow, tap “Phone preview” below.</p>}
  </div>
}

function PlayerCard({ goal, clip, api, jobs, track, cancel, refresh }: { goal: Goal; clip: Clip; api: Api; jobs: Running; track: ReturnType<typeof useJobs>['track']; cancel: (key: string) => Promise<void>; refresh: () => void }) {
  const [results, setResults] = useState<{ query: string; candidates: Candidate[] } | null>(null)
  const [error, setError] = useState('')
  const key = `${clip.player}:${goal.n}`
  const searchKey = `search:${key}`
  const job = jobs[key]
  const busy = !!job && !job.error
  const post = async <T,>(path: string, body: object) => api<T>(path, { method: 'POST', body: JSON.stringify({ n: goal.n, player: clip.player, ...body }) })
  const search = async (query?: string) => {
    setError(''); setResults(null)
    try { const r = await post<{ job: string }>('/socca/search', query ? { query } : {}); track(searchKey, r.job, j => setResults(j.result as { query: string; candidates: Candidate[] })) }
    catch (e) { setError((e as Error).message) }
  }
  const use = async (url: string) => {
    setError('')
    try { const r = await post<{ job: string | null }>('/socca/use', { url }); setResults(null); track(key, r.job) }
    catch (e) { setError((e as Error).message) }
  }
  const scrub = async () => {
    try { const r = await post<{ job: string | null }>('/socca/scrub', {}); track(key, r.job) }
    catch (e) { setError((e as Error).message) }
  }
  const detail = [clip.opponent && `vs ${clip.opponent}`, clip.competition, clip.date, clip.minute && `${clip.minute}'`].filter(Boolean).join(' · ')
  return <article className="socca-card" style={{ borderTopColor: clip.color }}>
    <header><span className="socca-dot" style={{ background: clip.color }} /><div><h2>{clip.display}</h2><p className="muted">{detail || 'No goal details'}</p></div></header>
    <JobLine job={job} onCancel={() => void cancel(key)} />
    <JobLine job={jobs[searchKey]} onCancel={() => void cancel(searchKey)} />
    {error && <p className="error" role="alert">{error}</p>}
    {clip.exists && !busy && <>
      <Trimmer clip={clip} n={goal.n} api={api} onSaved={refresh} />
      <div className="socca-row socca-small">
        {!clip.scrub && <button type="button" onClick={() => void scrub()}>Phone preview</button>}
        <button type="button" onClick={() => void search()}>Use a different clip</button>
      </div>
    </>}
    {!clip.exists && !busy && <>
      <div className="socca-row">
        {clip.url && <button type="button" className="primary" onClick={() => void use(clip.url)}>Re-download</button>}
        <button type="button" className={clip.url ? '' : 'primary'} onClick={() => void search()}>Find clips</button>
      </div>
      <p className="muted socca-hint">{clip.url ? 'The footage was cleared after the last render. Re-download it to trim again.' : 'No clip yet. Find one, and tap it to download.'}</p>
    </>}
    {results && <div className="socca-results">
      <form className="socca-search" onSubmit={e => { e.preventDefault(); const q = new FormData(e.currentTarget).get('q'); void search(String(q || '')) }}>
        <input name="q" defaultValue={results.query} aria-label="Search for a clip" enterKeyHint="search" /><button type="submit">Search</button>
      </form>
      {results.candidates.length === 0 && <p className="muted">Nothing found. Try different words.</p>}
      {results.candidates.map(c => <button type="button" key={c.url} className="socca-candidate" onClick={() => void use(c.url)}>
        {c.thumbnail ? <img src={`/api/socca/thumb?url=${encodeURIComponent(c.thumbnail)}`} alt="" loading="lazy" /> : <span className="socca-thumb-empty" />}
        <span><strong>{c.title}</strong><small>{[c.uploader, len(c.duration)].filter(Boolean).join(' · ')}</small>
          {c.note ? <em className="socca-note">⚠ {c.note}</em> : <em className="socca-ok">Looks right</em>}</span>
      </button>)}
      <button type="button" className="text-button" onClick={() => setResults(null)}>Close results</button>
    </div>}
  </article>
}

export function Socca({ api }: { api: Api }) {
  const [state, setState] = useState<State | null>(null)
  const [compareState, setCompareState] = useState<CompareState | null>(null)
  const [mode, setMode] = useState<'goals' | 'compare'>(() => localStorage.getItem('socca-mode') === 'compare' ? 'compare' : 'goals')
  const [n, setN] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState<number | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [notice, setNotice] = useState('')
  const trackRef = useRef<ReturnType<typeof useJobs>['track'] | null>(null)
  const load = useCallback(async () => {
    try {
      const [s, c] = await Promise.all([api<State>('/socca/state'), api<CompareState>('/socca/comparisons')])
      setState(s); setCompareState(c); setError('')
      setN(current => {
        if (current !== null) return current
        // the goal you were on, else the one after the last post, else the first not rendered
        const saved = Number(localStorage.getItem(GOAL_KEY))
        if (s.goals.some(g => g.n === saved)) return saved
        if (s.posted && s.goals.some(g => g.n === s.posted! + 1)) return s.posted + 1
        return s.goals.find(g => !g.output)?.n ?? s.goals[0]?.n ?? null
      })
      for (const [key, id] of Object.entries(s.jobs ?? {})) trackRef.current?.(key, id)
      for (const [key, id] of Object.entries(c.jobs ?? {})) {
        if (key.startsWith('compare:')) trackRef.current?.(key, id)
        else if (key.startsWith('build:')) trackRef.current?.(`compare-build:${key.slice(6)}`, id)
        else if (key.startsWith('suggest:')) trackRef.current?.(`compare-suggest:${key.slice(8)}`, id)
      }
    } catch (e) { setError((e as Error).message) }
  }, [api])
  const { jobs, track, cancel } = useJobs(api, load)
  trackRef.current = track
  useEffect(() => { void load() }, [load])
  useEffect(() => { localStorage.setItem('socca-mode', mode) }, [mode])
  useEffect(() => { setFile(null); setNotice(''); if (n !== null) localStorage.setItem(GOAL_KEY, String(n)) }, [n])
  const goal = state?.goals.find(g => g.n === n)
  const goalIndex = state?.goals.findIndex(g => g.n === n) ?? -1
  const posted = state?.posted ?? 0
  const missing = goal?.clips.filter(c => !c.exists).map(c => c.display) ?? []
  const buildKey = goal ? `build:${goal.n}` : ''
  const building = goal ? jobs[buildKey] : undefined
  const busyClips = goal?.clips.some(c => jobs[`${c.player}:${goal.n}`] && !jobs[`${c.player}:${goal.n}`].error)
  const render = async () => {
    if (!goal) return
    try { const r = await api<{ job: string }>('/socca/build', { method: 'POST', body: JSON.stringify({ n: goal.n }) }); track(buildKey, r.job) }
    catch (e) { setError((e as Error).message) }
  }
  // after a render both clips' footage is gone: one tap brings both back
  const redownloadBoth = async () => {
    if (!goal) return
    for (const c of goal.clips) {
      try {
        const r = await api<{ job: string | null }>('/socca/use', { method: 'POST', body: JSON.stringify({ n: goal.n, player: c.player, url: c.url }) })
        track(`${c.player}:${goal.n}`, r.job)
      } catch (e) { setError((e as Error).message) }
    }
  }
  const save = async () => {
    if (!goal?.output) return
    setNotice(''); setError('')
    try {
      const f = file ?? await fetchVideoFile(media(goal.output, goal.size), `daily-football-${goal.n}.mp4`, setSaving)
      setFile(f); setSaving(null)
      await navigator.share({ files: [f] })
      setNotice('If you chose Save Video, it is in Photos.')
    } catch (e) {
      setSaving(null)
      if (['AbortError', 'NotAllowedError'].includes((e as Error).name)) setNotice('Ready — tap Save to Photos again to open the share sheet.')
      else setError((e as Error).message)
    }
  }
  const label = (g: Goal) => `Goal #${g.n}${g.n <= posted ? ' · posted' : g.output ? ' · rendered' : g.ready ? ' · ready to render' : ''}`
  return <section className="socca-view" aria-label="Socca">
    <div className="socca-content">
      <p className="eyebrow">SOCCA</p>
      <div className="socca-modes" role="tablist" aria-label="Socca mode">
        <button type="button" role="tab" aria-selected={mode === 'goals'} className={mode === 'goals' ? 'on' : ''}
          onClick={() => setMode('goals')}>Goal comparison</button>
        <button type="button" role="tab" aria-selected={mode === 'compare'} className={mode === 'compare' ? 'on' : ''}
          onClick={() => setMode('compare')}>Moment comparison</button>
      </div>
      {error && <p className="error" role="alert">{error} <button type="button" className="text-button" onClick={() => void load()}>Retry</button></p>}
      {mode === 'compare' ? <SoccaCompare api={api} state={compareState} jobs={jobs} track={track} cancel={cancel}
        refresh={() => void load()} /> : <>
      <h1>Goal comparison</h1>
      <p className="muted">Trim each clip, choose a freeze frame, then render your comparison.</p>
      {!state && !error && <p className="muted" role="status">Starting Socca on your laptop…</p>}
      {state && state.goals.length === 0 && <p className="muted">No goals yet. Your comparisons will appear here when available.</p>}
      {state && state.goals.length > 0 && <div className="socca-goalbar">
        <button type="button" aria-label="Previous goal" disabled={goalIndex <= 0} onClick={() => setN(state.goals[goalIndex - 1].n)}>‹</button>
        <select aria-label="Goal number" value={n ?? ''} onChange={e => setN(Number(e.target.value))}>
          {state.goals.map(g => <option key={g.n} value={g.n}>{label(g)}</option>)}
        </select>
        <button type="button" aria-label="Next goal" disabled={goalIndex < 0 || goalIndex >= state.goals.length - 1} onClick={() => setN(state.goals[goalIndex + 1].n)}>›</button>
      </div>}
      {goal && goal.n <= posted && <p className="socca-banner">Goal #{goal.n} is already on TikTok. Your next post is goal #{posted + 1}. <button type="button" className="text-button" onClick={() => setN(posted + 1)}>Go there</button></p>}
      {goal && <>
        {goal.clips.map(clip => <PlayerCard key={`${goal.n}:${clip.player}`} goal={goal} clip={clip} api={api} jobs={jobs} track={track} cancel={cancel} refresh={() => void load()} />)}
        <article className="socca-card socca-render">
          <h2>Render goal #{goal.n}</h2>
          <p className="muted">Stacked and taking turns: {goal.clips[0]?.display} plays with its commentary while {goal.clips[1]?.display} waits on its freeze frame, then they swap. Rendering clears the downloaded footage; re-trimming later means re-downloading.</p>
          <JobLine job={building} onCancel={() => void cancel(buildKey)} />
          <button type="button" className="primary" disabled={missing.length > 0 || !!busyClips || (!!building && !building.error)} onClick={() => void render()}>
            {building && !building.error ? 'Rendering…' : goal.output ? 'Render again' : 'Render'}
          </button>
          {missing.length > 0 && <p className="muted socca-hint">Needs footage first: {missing.join(' and ')}.</p>}
          {missing.length > 1 && !busyClips && goal.clips.every(c => c.url) && <button type="button" className="socca-both" onClick={() => void redownloadBoth()}>Re-download both clips</button>}
          {!missing.length && busyClips && <p className="muted socca-hint">Waiting for a download to finish.</p>}
          {goal.output && <div className="socca-output">
            <video key={goal.size} src={media(goal.output, goal.size)} controls playsInline preload="metadata"
              poster={`/api/videos/socca/thumbnail?file=${encodeURIComponent(goal.output.replace(/^\/out\//, ''))}&v=${encodeURIComponent(goal.size)}`} />
            <CaptionBlock caption={goal.caption} />
            <button type="button" className="primary" disabled={saving !== null} onClick={() => void save()}>{saving !== null ? `Transferring… ${saving}%` : file ? 'Save to Photos — ready' : 'Save to Photos'}</button>
            {notice && <p className="muted socca-hint" role="status">{notice}</p>}
            <a href={`/api/videos/socca/file?file=${encodeURIComponent(goal.output.replace(/^\/out\//, ''))}&download=1`} download>Download to Files</a>
          </div>}
        </article>
      </>}
      </>}
    </div>
  </section>
}
