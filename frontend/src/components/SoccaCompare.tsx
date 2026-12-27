import { useEffect, useRef, useState } from 'react'
import { fetchVideoFile } from './saveVideo'
import { CaptionBlock } from './CopyButton'

// Phone panel for socca's moment comparisons: "Ronaldo's first UCL hat-trick
// vs Messi's first UCL hat-trick". Resolve each player's game on the laptop,
// pick one video per side, mark as many clips as the moment needs (three for a
// hat-trick), reorder them, then render and save the finished comparison.

type Api = <T,>(path: string, init?: RequestInit) => Promise<T>
type Job = { status: string; message: string; result: Record<string, unknown> | null; error: string | null; cancelled?: boolean }
export type Running = Record<string, { id: string; message: string; error?: string }>

export type GameGoal = { n: number; minute: string; goal_type?: string }
export type Game = {
  title: string; competition: string; round?: string; date: string
  home: string; away: string; source?: string; leg?: string
  goals?: GameGoal[]; moments?: string[]; goal_count?: number
  note?: string; scorer?: string
}
type GameCandidate = Game & { note?: string }
type CompareClip = { id: string; in: number; out: number; label: string; play: string; exists: boolean }
type CompareSide = {
  player: string; display: string; color: string; game: Game
  game_label: string; fixture: string; src: string; url: string; video_title: string
  play: string; exists: boolean; scrub: string; suggest: string; duration: number
  clips: CompareClip[]
}
type Comparison = {
  id: string; title: string; kicker: string; query: string; hook: string
  expected: number; sides: CompareSide[]; ready: boolean; duration: number
  output: string; size: string; caption?: string
}
type Proposal = { in: number; out: number; label: string; confidence?: number; reasons?: string[] }
type ProposalList = { expected: number; proposals: Proposal[] }
export type CompareState = {
  comparisons: Comparison[]; selected: string
  roster: { key: string; display: string; color: string; club?: string }[]
  moment_presets: string[]; jobs?: Record<string, string>
}
type Resolved = {
  query: string; players: string[]
  sides: Record<string, { display: string; color: string; candidates: GameCandidate[] }>
}
type Candidate = { url: string; title: string; duration: number | null; uploader: string; thumbnail: string; note: string }

const media = (p: string, version = '') => `/api/socca/media?path=${encodeURIComponent(p)}${version ? `&v=${encodeURIComponent(version)}` : ''}`
const secs = (t: number) => `${t.toFixed(1)}s`
const len = (d: number | null) => d ? `${Math.floor(d / 60)}:${String(Math.round(d % 60)).padStart(2, '0')}` : ''

function JobLine({ job, onCancel }: { job?: { message: string; error?: string }; onCancel: () => void }) {
  if (!job) return null
  if (job.error) return <p className="error" role="alert">{job.error}</p>
  return <p className="socca-job" role="status"><span className="socca-spinner" aria-hidden="true" />{job.message}<button type="button" className="text-button" onClick={onCancel}>Cancel</button></p>
}

export function SoccaCompare({ api, state, jobs, track, cancel, refresh }: {
  api: Api; state: CompareState | null; jobs: Running
  track: (key: string, id: string | null, done?: (job: Job) => void) => void
  cancel: (key: string) => Promise<void>; refresh: () => void
}) {
  const roster = state?.roster
  const [left, setLeft] = useState(() => localStorage.getItem('socca-compare-left') || 'ronaldo')
  const [right, setRight] = useState(() => localStorage.getItem('socca-compare-right') || 'messi')
  const [query, setQuery] = useState('')
  const [resolved, setResolved] = useState<Resolved | null>(null)
  const [picks, setPicks] = useState<Record<string, GameCandidate>>({})
  const [error, setError] = useState('')

  useEffect(() => {
    if (!roster?.length) return
    const keys = roster.map(p => p.key)
    if (!keys.includes(left)) setLeft(keys.includes('ronaldo') ? 'ronaldo' : keys[0])
    if (!keys.includes(right) || right === left) {
      setRight(keys.includes('messi') && left !== 'messi' ? 'messi'
        : (keys.find(key => key !== left) || keys[0]))
    }
  }, [roster, left, right])
  useEffect(() => { localStorage.setItem('socca-compare-left', left) }, [left])
  useEffect(() => { localStorage.setItem('socca-compare-right', right) }, [right])

  const resolve = async () => {
    setError('')
    if (!left || !right || left === right) return setError('Pick two different players.')
    if (!query.trim()) return setError('Describe the moment — e.g. “first UCL hat-trick”.')
    try {
      const r = await api<{ job: string }>('/socca/compare-resolve', {
        method: 'POST', body: JSON.stringify({ players: [left, right], query: query.trim() }),
      })
      setResolved(null)
      setPicks({})
      track('compare:resolve', r.job, job => setResolved(job.result as unknown as Resolved))
    } catch (e) { setError((e as Error).message) }
  }

  const create = async () => {
    if (!resolved) return
    const sides = resolved.players.map(key => ({
      player: key, display: resolved.sides[key].display,
      color: resolved.sides[key].color, game: picks[key],
    }))
    if (sides.some(side => !side.game)) return setError('Pick a game for both players.')
    setError('')
    try {
      await api('/socca/compare-create', {
        method: 'POST', body: JSON.stringify({ query: resolved.query, title: resolved.query, sides }),
      })
      setResolved(null)
      setPicks({})
      setQuery('')
      refresh()
    } catch (e) { setError((e as Error).message) }
  }

  const select = async (id: string) => {
    try {
      await api('/socca/compare-select', { method: 'POST', body: JSON.stringify({ id }) })
      refresh()
    } catch (e) { setError((e as Error).message) }
  }

  const comp = state?.comparisons.find(item => item.id === state.selected) ?? state?.comparisons[0] ?? null
  if (!state && !error) return <p className="muted" role="status">Starting Socca on your laptop…</p>

  return <>
    {error && <p className="error" role="alert">{error}</p>}
    <h1>Moment comparison</h1>
    <p className="muted">Pick two players and describe the moment — each side gets its own game and as many clips as it needs.</p>

    <article className="socca-card socca-new-compare">
      <h2>New comparison</h2>
      <div className="socca-row socca-pair-pick">
        <select aria-label="First player" value={left} onChange={e => setLeft(e.target.value)}>
          {(roster ?? []).map(p => <option key={p.key} value={p.key}>{p.display}</option>)}
        </select>
        <span className="muted">vs</span>
        <select aria-label="Second player" value={right} onChange={e => setRight(e.target.value)}>
          {(roster ?? []).map(p => <option key={p.key} value={p.key}>{p.display}</option>)}
        </select>
      </div>
      <div className="socca-row">
        <input className="socca-moment" value={query} onChange={e => setQuery(e.target.value)}
          placeholder="first UCL hat-trick" aria-label="Moment description" enterKeyHint="search"
          onKeyDown={e => { if (e.key === 'Enter') void resolve() }} />
      </div>
      <div className="socca-presets">
        {(state?.moment_presets ?? []).map(preset => (
          <button type="button" key={preset} className={'socca-preset' + (query === preset ? ' on' : '')}
            onClick={() => setQuery(preset)}>{preset}</button>
        ))}
      </div>
      <JobLine job={jobs['compare:resolve']} onCancel={() => void cancel('compare:resolve')} />
      <button type="button" className="primary socca-wide" disabled={!!jobs['compare:resolve'] && !jobs['compare:resolve'].error}
        onClick={() => void resolve()}>Find games</button>

      {resolved && <div className="socca-resolve">
        {resolved.players.map(key => {
          const side = resolved.sides[key]
          const candidates = side?.candidates ?? []
          return <div key={key} className="socca-resolve-side">
            <h3>{side?.display || key}</h3>
            {candidates.length === 0 && <p className="muted socca-hint">No game matched — try another description like “first hat-trick”, or create it from the laptop.</p>}
            {candidates.map((candidate, index) => {
              const picked = picks[key] === candidate
              const fixture = candidate.home && candidate.away ? `${candidate.home} vs ${candidate.away}` : candidate.title
              return <button type="button" key={`${candidate.title}-${index}`}
                className={'socca-candidate socca-game' + (picked ? ' on' : '')}
                onClick={() => setPicks(current => ({ ...current, [key]: candidate }))}>
                <span>
                  <strong>{fixture}</strong>
                  <small>{[candidate.competition, candidate.round, candidate.leg, candidate.date].filter(Boolean).join(' · ')}</small>
                  {candidate.moments?.length ? <em className="socca-ok">{candidate.goal_count ?? candidate.moments.length} goals · {candidate.moments.join(' · ')}</em> : null}
                </span>
              </button>
            })}
          </div>
        })}
        <div className="socca-row">
          <button type="button" onClick={() => { setResolved(null); setPicks({}) }}>Cancel</button>
          <button type="button" className="primary" disabled={resolved.players.some(key => !picks[key])}
            onClick={() => void create()}>Create comparison</button>
        </div>
      </div>}
    </article>

    {(state?.comparisons.length ?? 0) > 0 && <div className="socca-goalbar">
      <select aria-label="Comparison" value={comp?.id ?? ''} onChange={e => void select(e.target.value)}>
        {state!.comparisons.map(item => <option key={item.id} value={item.id}>
          {item.title}{item.output ? ' · rendered' : item.ready ? ' · ready' : ''}
        </option>)}
      </select>
    </div>}

    {state && state.comparisons.length === 0 && !resolved &&
      <p className="muted">No comparisons yet. Describe a moment above — e.g. “first UCL hat-trick” — and find each player’s game.</p>}

    {comp && <ComparisonView key={comp.id} api={api} comp={comp} jobs={jobs} track={track} cancel={cancel}
      refresh={refresh} />}
  </>
}

function ComparisonView({ api, comp, jobs, track, cancel, refresh }: {
  api: Api; comp: Comparison; jobs: Running
  track: (key: string, id: string | null, done?: (job: Job) => void) => void
  cancel: (key: string) => Promise<void>; refresh: () => void
}) {
  const [hook, setHook] = useState(comp.hook || '')
  const [saving, setSaving] = useState<number | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  useEffect(() => { setHook(comp.hook || ''); setFile(null); setNotice('') }, [comp.id, comp.hook, comp.size])
  const buildKey = `compare-build:${comp.id}`
  const building = jobs[buildKey]
  const sideBusy = comp.sides.some(side => jobs[`compare:${comp.id}:${side.player}`])

  const render = async () => {
    setError('')
    try {
      const r = await api<{ job: string }>('/socca/compare-build', {
        method: 'POST', body: JSON.stringify({ id: comp.id, hook }),
      })
      track(buildKey, r.job)
    } catch (e) { setError((e as Error).message) }
  }

  const save = async () => {
    if (!comp.output) return
    setNotice(''); setError('')
    try {
      const f = file ?? await fetchVideoFile(media(comp.output, comp.size), `${comp.id}.mp4`, setSaving)
      setFile(f); setSaving(null)
      await navigator.share({ files: [f] })
      setNotice('If you chose Save Video, it is in Photos.')
    } catch (e) {
      setSaving(null)
      if (['AbortError', 'NotAllowedError'].includes((e as Error).name)) setNotice('Ready — tap Save to Photos again to open the share sheet.')
      else setError((e as Error).message)
    }
  }

  const missing = comp.sides.filter(side => !side.clips.length || !side.exists).map(side => side.display)

  return <>
    <article className="socca-card socca-compare-head">
      <h2>{comp.title}</h2>
      <p className="muted">{[comp.kicker, comp.query].filter(Boolean).join(' · ')}</p>
    </article>
    {comp.sides.map(side => <SideCard key={`${comp.id}:${side.player}`} api={api} comp={comp} side={side}
      jobs={jobs} track={track} cancel={cancel} refresh={refresh} />)}
    <article className="socca-card socca-render">
      <h2>Render comparison</h2>
      <p className="muted">Each side plays its clips in order, then both names come up with “who wins?”. Footage is kept so you can re-trim.</p>
      <label className="socca-hint" htmlFor={`compare-hook-${comp.id}`}>Intro text (optional)</label>
      <input id={`compare-hook-${comp.id}`} className="socca-moment" value={hook}
        placeholder="e.g. FIRST UCL HAT-TRICK" onChange={e => setHook(e.target.value)} />
      <JobLine job={building} onCancel={() => void cancel(buildKey)} />
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" className="primary" disabled={!comp.ready || sideBusy || (!!building && !building.error)}
        onClick={() => void render()}>
        {building && !building.error ? 'Rendering…' : comp.output ? 'Render again' : 'Render'}
      </button>
      {missing.length > 0 && <p className="muted socca-hint">Needs a video and at least one clip for: {missing.join(' and ')}.</p>}
      {comp.output && <div className="socca-output">
        <video key={comp.size} src={media(comp.output, comp.size)} controls playsInline preload="metadata"
          poster={`/api/videos/socca/thumbnail?file=${encodeURIComponent(comp.output.replace(/^\/out\//, ''))}&v=${encodeURIComponent(comp.size)}`} />
        <CaptionBlock caption={comp.caption} />
        <button type="button" className="primary" disabled={saving !== null} onClick={() => void save()}>
          {saving !== null ? `Transferring… ${saving}%` : file ? 'Save to Photos — ready' : 'Save to Photos'}
        </button>
        {notice && <p className="muted socca-hint" role="status">{notice}</p>}
        <a href={`/api/videos/socca/file?file=${encodeURIComponent(comp.output.replace(/^\/out\//, ''))}&download=1`} download>Download to Files</a>
      </div>}
    </article>
  </>
}

function SideCard({ api, comp, side, jobs, track, cancel, refresh }: {
  api: Api; comp: Comparison; side: CompareSide; jobs: Running
  track: (key: string, id: string | null, done?: (job: Job) => void) => void
  cancel: (key: string) => Promise<void>; refresh: () => void
}) {
  const [error, setError] = useState('')
  const [results, setResults] = useState<{ query: string; candidates: Candidate[] } | null>(null)
  const [proposals, setProposals] = useState<ProposalList | null>(null)
  const jobKey = `compare:${comp.id}:${side.player}`
  const searchKey = `compare-search:${comp.id}:${side.player}`
  const suggestKey = `compare-suggest:${comp.id}:${side.player}`
  const job = jobs[jobKey]
  const busy = !!job && !job.error

  const suggest = async () => {
    setError('')
    try {
      const r = await api<{ job: string }>('/socca/compare-suggest', {
        method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player }),
      })
      track(suggestKey, r.job, j => setProposals(j.result as unknown as ProposalList))
    } catch (e) { setError((e as Error).message) }
  }
  const addProposal = async (item: Proposal) => {
    setError('')
    try {
      await api('/socca/compare-clip', {
        method: 'POST', body: JSON.stringify({
          id: comp.id, player: side.player, in: item.in, out: item.out, label: item.label,
        }),
      })
      refresh()
    } catch (e) { setError((e as Error).message) }
  }
  const addAllProposals = async () => {
    if (!proposals) return
    setError('')
    try {
      for (const item of proposals.proposals) {
        await api('/socca/compare-clip', {
          method: 'POST', body: JSON.stringify({
            id: comp.id, player: side.player, in: item.in, out: item.out, label: item.label,
          }),
        })
      }
      setProposals(null)
      refresh()
    } catch (e) { setError((e as Error).message) }
  }

  const applyVideo = async (url: string, title = '') => {
    if (!url) return setError('Paste a URL or local path first.')
    setError('')
    try {
      const r = await api<{ job: string | null }>('/socca/compare-use-video', {
        method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player, url, title }),
      })
      setResults(null)
      track(jobKey, r.job)
    } catch (e) { setError((e as Error).message) }
  }
  const findVideo = async (searchQuery?: string) => {
    setError(''); setResults(null)
    try {
      const r = await api<{ job: string }>('/socca/compare-find-video', {
        method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player, query: searchQuery ?? side.suggest }),
      })
      track(searchKey, r.job, j => setResults(j.result as unknown as { query: string; candidates: Candidate[] }))
    } catch (e) { setError((e as Error).message) }
  }

  const fixture = side.fixture || side.game_label
  const where = [side.game.competition, side.game.round, side.game.leg, side.game.date].filter(Boolean).join(' · ')
  const moments = side.game.moments?.length ? side.game.moments.join(' · ') : ''

  return <article className="socca-card socca-compare-side" style={{ borderTopColor: side.color }}>
    <header>
      <span className="socca-dot" style={{ background: side.color }} />
      <div><h2>{side.display}</h2><p className="muted">{fixture}{where ? ` · ${where}` : ''}</p></div>
    </header>
    <p className="muted socca-hint">
      {moments ? `${side.game.goal_count ?? side.game.moments?.length} goals: ${moments} · ` : ''}
      {side.clips.length}{comp.expected ? `/${comp.expected}` : ''} clip(s)
    </p>
    <JobLine job={job} onCancel={() => void cancel(jobKey)} />
    <JobLine job={jobs[searchKey]} onCancel={() => void cancel(searchKey)} />
    <JobLine job={jobs[suggestKey]} onCancel={() => void cancel(suggestKey)} />
    {error && <p className="error" role="alert">{error}</p>}

    {side.exists ? <>
      <MultiClipEditor api={api} comp={comp} side={side} refresh={refresh} onError={setError} />
      <div className="socca-row socca-small">
        <button type="button" onClick={() => void suggest()}>Suggest clips</button>
        <button type="button" onClick={() => void findVideo()}>Use a different video</button>
      </div>
      {proposals && <div className="socca-compare-clips socca-suggestions">
        <p className="muted socca-hint">
          {proposals.proposals.length
            ? `${proposals.proposals.length} suggested clip(s) — preview and keep what is right`
            : 'No clear moments found — trim them by hand above.'}
        </p>
        {proposals.proposals.map((item, index) => <div key={`${item.in}-${item.out}-${index}`} className="socca-compare-clip">
          <span className="socca-compare-clip-main">
            <span><strong>{item.label || `Moment ${index + 1}`}</strong></span>
            <small>{secs(item.in)} – {secs(item.out)}{item.confidence ? ` · conf ${item.confidence}` : ''}</small>
          </span>
          <div className="socca-compare-clip-actions">
            <button type="button" onClick={() => void addProposal(item)}>+ Add</button>
          </div>
        </div>)}
        {proposals.proposals.length > 1 && <button type="button" className="socca-wide"
          onClick={() => void addAllProposals()}>Add all {proposals.proposals.length}</button>}
      </div>}
    </> : !busy && <>
      <div className="socca-row">
        {side.url && <button type="button" className="primary" onClick={() => void applyVideo(side.url, side.video_title)}>Re-download</button>}
        <button type="button" className={side.url ? '' : 'primary'} onClick={() => void findVideo()}>Find highlights</button>
      </div>
      <div className="socca-row">
        <input className="socca-moment" placeholder="…or paste a video URL / local path" aria-label="Video URL or path" enterKeyHint="go"
          onKeyDown={e => { if (e.key === 'Enter') void applyVideo((e.target as HTMLInputElement).value.trim()) }} id={`compare-url-${comp.id}-${side.player}`} />
        <button type="button" onClick={() => {
          const input = document.getElementById(`compare-url-${comp.id}-${side.player}`) as HTMLInputElement | null
          void applyVideo(input?.value.trim() ?? '')
        }}>Use</button>
      </div>
      <p className="muted socca-hint">No video for this side yet. Find the match highlights, then mark each goal clip.</p>
    </>}

    {results && <div className="socca-results">
      <form className="socca-search" onSubmit={e => { e.preventDefault(); const q = new FormData(e.currentTarget).get('q'); void findVideo(String(q || '')) }}>
        <input name="q" defaultValue={results.query} aria-label="Search for a video" enterKeyHint="search" /><button type="submit">Search</button>
      </form>
      {results.candidates.length === 0 && <p className="muted">Nothing found. Try different words.</p>}
      {results.candidates.map(c => <button type="button" key={c.url} className="socca-candidate" onClick={() => void applyVideo(c.url, c.title)}>
        {c.thumbnail ? <img src={`/api/socca/thumb?url=${encodeURIComponent(c.thumbnail)}`} alt="" loading="lazy" /> : <span className="socca-thumb-empty" />}
        <span><strong>{c.title}</strong><small>{[c.uploader, len(c.duration)].filter(Boolean).join(' · ')}</small>
          {c.note ? <em className="socca-note">⚠ {c.note}</em> : <em className="socca-ok">Looks right</em>}</span>
      </button>)}
      <button type="button" className="text-button" onClick={() => setResults(null)}>Close results</button>
    </div>}
  </article>
}

function MultiClipEditor({ api, comp, side, refresh, onError }: {
  api: Api; comp: Comparison; side: CompareSide; refresh: () => void; onError: (message: string) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(8)
  const [now, setNow] = useState(0)
  const [label, setLabel] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const stopAt = useRef<number | null>(null)
  const seek = (t: number) => { const v = video.current; if (v) { v.pause(); v.currentTime = t } }
  const nudge = (d: number) => { const v = video.current; if (v) seek(Math.max(0, Math.min(v.duration || 1e9, v.currentTime + d))) }
  const preview = () => { const v = video.current; if (!v) return; v.currentTime = start; stopAt.current = end; void v.play() }
  const playClip = (clip: CompareClip) => { const v = video.current; if (!v) return; v.currentTime = clip.in; stopAt.current = clip.out; void v.play() }

  const post = async (body: object, done: string) => {
    setStatus('Saving…')
    try {
      await api('/socca/compare-clip', { method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player, ...body }) })
      setStatus(done)
      refresh()
    } catch (e) { onError((e as Error).message) }
  }

  const add = async () => {
    if (!(end > start)) return onError('End must be after start.')
    await post({ in: Number(start.toFixed(2)), out: Number(end.toFixed(2)), label }, 'Clip added')
    // Roll the window forward so capturing a hat-trick is one motion.
    const span = end - start
    setStart(end); setEnd(end + span); setLabel('')
    seek(end)
  }
  const saveEdit = async () => {
    if (!editing) return
    if (!(end > start)) return onError('End must be after start.')
    await post({ clip: editing, in: Number(start.toFixed(2)), out: Number(end.toFixed(2)), label }, 'Clip saved')
    setEditing(null)
  }
  const edit = (clip: CompareClip) => {
    setEditing(clip.id); setStart(clip.in); setEnd(clip.out); setLabel(clip.label); seek(clip.in)
  }
  const remove = async (clip: CompareClip) => {
    try {
      await api('/socca/compare-clip-delete', { method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player, clip: clip.id }) })
      if (editing === clip.id) setEditing(null)
      refresh()
    } catch (e) { onError((e as Error).message) }
  }
  const move = async (clip: CompareClip, delta: number) => {
    try {
      await api('/socca/compare-clip-move', { method: 'POST', body: JSON.stringify({ id: comp.id, player: side.player, clip: clip.id, delta }) })
      refresh()
    } catch (e) { onError((e as Error).message) }
  }

  return <div className="socca-trim socca-multiclip">
    <video ref={video} src={media(side.scrub || side.play)} playsInline controls preload="metadata"
      onTimeUpdate={e => { const t = e.currentTarget.currentTime; setNow(t); if (stopAt.current !== null && t >= stopAt.current) { e.currentTarget.pause(); stopAt.current = null } }} />
    <div className="socca-now" aria-live="off">{secs(now)}</div>
    <div className="socca-nudge" role="group" aria-label="Step through the video">
      <button type="button" onClick={() => nudge(-1)}>−1s</button><button type="button" onClick={() => nudge(-0.2)}>−0.2s</button>
      <button type="button" onClick={() => nudge(0.2)}>+0.2s</button><button type="button" onClick={() => nudge(1)}>+1s</button>
    </div>
    <div className="socca-marks">
      <button type="button" className="socca-mark" onClick={() => setStart(now)}>Set start<strong>{secs(start)}</strong></button>
      <button type="button" className="socca-mark" onClick={() => setEnd(Math.max(now, start + 0.2))}>Set end<strong>{secs(end)}</strong></button>
    </div>
    <div className="socca-row">
      <input className="socca-moment" value={label} onChange={e => setLabel(e.target.value)}
        placeholder="clip label (optional) — e.g. 13'" aria-label="Clip label" />
    </div>
    <div className="socca-row">
      <button type="button" onClick={preview}>▶ Play trim ({secs(end - start)})</button>
      {editing
        ? <><button type="button" className="primary" onClick={() => void saveEdit()}>Save clip</button>
          <button type="button" onClick={() => { setEditing(null); setLabel('') }}>Cancel edit</button></>
        : <button type="button" className="primary" onClick={() => void add()}>Add clip</button>}
    </div>
    <p className="muted socca-hint" role="status">{status || (editing ? 'Editing a saved clip.' : 'Mark from playhead, then Add clip. The window rolls forward after each one.')}</p>

    <div className="socca-compare-clips">
      {side.clips.length === 0 && <p className="muted socca-hint">No clips yet. A hat-trick needs three — add each goal from the video above.</p>}
      {side.clips.map((clip, index) => <div key={clip.id} className={'socca-compare-clip' + (editing === clip.id ? ' on' : '')}>
        <button type="button" className="socca-compare-clip-main" onClick={() => edit(clip)}>
          <span>{index + 1}. <strong>{clip.label || `Clip ${index + 1}`}</strong></span>
          <small>{secs(clip.in)} – {secs(clip.out)}</small>
        </button>
        <div className="socca-compare-clip-actions">
          <button type="button" aria-label="Play clip" onClick={() => playClip(clip)}>▶</button>
          <button type="button" aria-label="Move earlier" disabled={index === 0} onClick={() => void move(clip, -1)}>↑</button>
          <button type="button" aria-label="Move later" disabled={index === side.clips.length - 1} onClick={() => void move(clip, 1)}>↓</button>
          <button type="button" aria-label="Delete clip" onClick={() => void remove(clip)}>×</button>
        </div>
      </div>)}
    </div>
  </div>
}
