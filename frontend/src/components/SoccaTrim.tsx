import { useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { stillAt } from './soccaPlayer'
import type { StillSheet } from './soccaPlayer'
import { goals, moveEdge, nextShot, original, preview as edgePreview, replaysInUse, setReplays, snapTo, toggleReplay } from './soccaTweak'
import type { Edge, TweakClip } from './soccaTweak'

// The trimmer shared by goal videos and moment comparisons: play the cut, drag its ends along a
// strip of pictures, step to a camera change, swap the replay.

const secs = (t: number) => `${t.toFixed(1)}s`

// The seconds around a clip as pictures. Drag either end: the video follows your thumb, and an end
// let go near a camera change lands on it.
const CELLS = 9
function TrimBar({ clip, stills, now, seek, onMove }: {
  clip: TweakClip; stills: StillSheet; now: number; seek: (t: number) => void; onMove: (edge: Edge, to: number) => void
}) {
  const bar = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<{ edge: Edge; at: number } | null>(null)
  const low = Math.max(0, clip.in - 7)
  const high = Math.min(stills.duration || Infinity, clip.out + 7)
  const at = { start: drag?.edge === 'start' ? drag.at : clip.in, end: drag?.edge === 'end' ? drag.at : clip.out }
  const place = (t: number) => `${Math.max(0, Math.min(1, (t - low) / (high - low))) * 100}%`
  const time = (x: number) => {
    const box = bar.current!.getBoundingClientRect()
    return low + Math.max(0, Math.min(1, (x - box.left) / box.width)) * (high - low)
  }
  const follow = (edge: Edge, x: number) => {
    const wanted = time(x)
    const t = edge === 'start' ? Math.min(wanted, clip.out - 0.5) : Math.max(wanted, clip.in + 0.5)
    const spot = snapTo(stills.shots ?? [], edge, t)
    setDrag({ edge, at: spot }); seek(spot)
  }
  const handle = (edge: Edge) => <div className={`socca-handle ${edge}`} style={{ left: place(at[edge]) }}
    role="slider" tabIndex={0} aria-label={edge === 'start' ? 'Start of the clip' : 'End of the clip'}
    aria-valuemin={Math.round(low)} aria-valuemax={Math.round(high)} aria-valuenow={Number(at[edge].toFixed(1))} aria-valuetext={secs(at[edge])}
    onKeyDown={e => { const by = e.key === 'ArrowLeft' ? -0.2 : e.key === 'ArrowRight' ? 0.2 : 0; if (by) { e.preventDefault(); onMove(edge, at[edge] + by) } }}
    onPointerDown={(e: PointerEvent<HTMLDivElement>) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ edge, at: at[edge] }) }}
    onPointerMove={e => { if (drag?.edge === edge) follow(edge, e.clientX) }}
    onPointerCancel={() => setDrag(null)}
    onPointerUp={() => { if (!drag) return; const to = drag.at; setDrag(null); if (Math.abs(to - clip[edge === 'start' ? 'in' : 'out']) > 0.05) onMove(edge, to) }}>
    {drag?.edge === edge && <output>{secs(drag.at)}</output>}
  </div>
  return <div className="socca-bar" ref={bar} onClick={e => { if (!(e.target as HTMLElement).closest('.socca-handle')) seek(time(e.clientX)) }}>
    <div className="socca-bar-cells" aria-hidden="true">{Array.from({ length: CELLS }, (_, i) => {
      const t = low + (i + 0.5) / CELLS * (high - low)
      return <span key={i}><i style={stillAt(stills, Math.max(0, Math.min(stills.count - 1, Math.floor(t / stills.step))))} /></span>
    })}</div>
    <div className="socca-bar-off" style={{ left: 0, width: place(at.start) }} />
    <div className="socca-bar-off" style={{ left: place(at.end), right: 0 }} />
    <div className="socca-bar-keep" style={{ left: place(at.start), width: `calc(${place(at.end)} - ${place(at.start)})` }} />
    {now >= low && now <= high && <div className="socca-bar-now" style={{ left: place(now) }} />}
    {handle('start')}{handle('end')}
  </div>
}

// Pick a goal, move either end, choose the replay. Every tap plays the bit that changed.
export function GoalTweaks({ clips, stills, now, change, undo, play, seek }: {
  clips: TweakClip[]; stills: StillSheet | null; now: number
  change: (next: TweakClip[]) => void; undo: (() => void) | null
  play: (parts: [number, number][]) => void; seek: (t: number) => void
}) {
  const shots = stills?.shots ?? []
  const duration = stills?.duration ?? 0
  const [picked, setPicked] = useState(0)
  const [part, setPart] = useState(0)
  const spans = goals(clips)
  const at = Math.min(picked, spans.length - 1)
  const span = spans[at]
  const main = clips[span[0]]
  const parts = clips.slice(span[0], span[1])
  const index = span[0] + Math.min(part, parts.length - 1)
  const clip = clips[index]
  const inUse = replaysInUse(clips, span)
  const offered = main.replays ?? []
  const reset = original(clips, span)
  const whole = (list: TweakClip[]) => list.map((c): [number, number] => [c.in, c.out])

  const move = (edge: Edge, to: number | null) => {
    if (to === null) return
    const next = moveEdge(clips, index, edge, to, duration)
    change(next)
    play([edgePreview(next[index], edge)])
  }
  const pickReplay = (choice: number) => {
    const next = choice < 0 ? setReplays(clips, span, []) : toggleReplay(clips, span, choice)
    change(next); setPart(0)
    const now = goals(next)[at]
    const added = choice >= 0 && !inUse.includes(choice)
    play(added ? [offered[choice]] : [edgePreview(next[now[1] - 1], 'end')])
  }
  const edgeRow = (edge: Edge) => {
    const time = edge === 'start' ? clip.in : clip.out
    const name = edge === 'start' ? 'Start' : 'End'
    const before = nextShot(shots, edge, time, -1), after = nextShot(shots, edge, time, 1)
    return <div className="socca-edge" role="group" aria-label={`${name} of the clip`}>
      <button type="button" className="socca-edge-name" aria-label={`Play the ${edge} of the clip`} onClick={() => play([edgePreview(clip, edge)])}>▶ {name}<small>{secs(time)}</small></button>
      <button type="button" aria-label={`${name}: previous camera change`} disabled={before === null} onClick={() => move(edge, before)}>⇤ shot</button>
      <button type="button" aria-label={`${name}: half a second earlier`} onClick={() => move(edge, time - 0.5)}>−½s</button>
      <button type="button" aria-label={`${name}: half a second later`} onClick={() => move(edge, time + 0.5)}>+½s</button>
      <button type="button" aria-label={`${name}: next camera change`} disabled={after === null} onClick={() => move(edge, after)}>shot ⇥</button>
    </div>
  }

  return <div className="socca-tweaks">
    <div className="socca-chips" role="group" aria-label="Goals">
      {spans.length > 1 && spans.map(([first, last], i) => <button type="button" key={clips[first].id} aria-pressed={i === at} className={i === at ? 'on' : ''}
        onClick={() => { setPicked(i); setPart(0); play(whole(clips.slice(first, last))) }}>
        {clips[first].label || `Goal ${i + 1}`}{clips.slice(first, last).some(c => c.check || c.proof === '') ? ' ⚠' : ''}</button>)}
      {spans.length > 1 && <button type="button" onClick={() => play(whole(clips))}>▶ All</button>}
    </div>
    {parts.some(c => c.check) && <p className="socca-note">⚠ Look at this one: {parts.map(c => c.check).filter(Boolean).join('; ')}</p>}
    {main.proof && <p className="socca-ok">✓ Right goal: {main.proof}</p>}
    {main.proof === '' && <p className="socca-note">⚠ Nothing on screen proves this is the right goal. Check it yourself.</p>}
    {parts.length > 1 && <div className="socca-chips" role="group" aria-label="Which part to trim">
      {parts.map((c, i) => <button type="button" key={c.id} aria-pressed={c === clip} className={c === clip ? 'on' : ''}
        onClick={() => { setPart(i); play([[c.in, c.out]]) }}>{!c.replay ? 'Trim goal' : parts.length > 2 ? `Trim replay ${i}` : 'Trim replay'}</button>)}
    </div>}
    {stills && <TrimBar key={`${clip.id}:${clip.in}:${clip.out}`} clip={clip} stills={stills} now={now} seek={seek} onMove={move} />}
    {edgeRow('start')}
    {edgeRow('end')}
    {(offered.length > 0 || inUse.length > 0) && <div className="socca-chips" role="group" aria-label="Replays to play">
      <span>Replays</span>
      <button type="button" aria-pressed={!inUse.length} className={inUse.length ? '' : 'on'} onClick={() => pickReplay(-1)}>None</button>
      {offered.map(([a, b], i) => <button type="button" key={`${a}-${b}`} aria-pressed={inUse.includes(i)} className={inUse.includes(i) ? 'on' : ''} onClick={() => pickReplay(i)}>{i + 1}<small>{(b - a).toFixed(0)}s</small></button>)}
    </div>}
    <div className="socca-row socca-small">
      <button type="button" className="primary" onClick={() => play(whole(parts))}>▶ Play goal</button>
      <button type="button" disabled={!undo} onClick={() => undo?.()}>Undo</button>
      {main.auto && <button type="button" disabled={!reset} onClick={() => { if (reset) { change(reset); setPart(0) } }}>Automatic cut</button>}
    </div>
  </div>
}
