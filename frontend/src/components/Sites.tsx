import { useCallback, useEffect, useState } from 'react'

// How each website is doing: visitors from Vercel Web Analytics, clicks from Google Search Console.

type Api = <T,>(path: string, init?: RequestInit) => Promise<T>
type Failed = { error: string }
type Visits = {
  from: string; to: string; visitors: number; views: number; days: { date: string; visitors: number; views: number }[]
  pages: { page: string; views: number }[]; sources: { source: string; views: number }[]
}
type Totals = { clicks: number; impressions: number }
type Search = {
  from: string; to: string; now: Totals; before: Totals; days: ({ date: string } & Totals)[]
  queries: ({ query: string; position: number } & Totals)[]
  sitemaps: { url: string; errors: number }[]
}
type Site = { name: string; url: string; visits: Visits | Failed | null; search: Search | Failed }
type Reading = { at: string; sites: Site[] }

const DAYS = 28
const count = (value: number) => Math.round(value).toLocaleString()
const day = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
const host = (url: string) => new URL(url).hostname.replace(/^www\./, '')
/** "up 12%", or nothing when the numbers are too small for a percentage to mean much. */
function change(now: number, before: number, period: string) {
  if (before < 20) return ''
  const percent = Math.round((now / before - 1) * 100)
  return percent ? `${percent > 0 ? '▲ up' : '▼ down'} ${Math.abs(percent)}% on ${period}` : `same as ${period}`
}

let last: Reading | null = null // kept when switching tabs

export function Sites({ api }: { api: Api }) {
  const [reading, setReading] = useState(last)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const load = useCallback(async (refresh = false) => {
    setBusy(true); setError('')
    try { last = await api<Reading>(`/sites${refresh ? '?refresh=1' : ''}`); setReading(last) }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }, [api])
  useEffect(() => { void load() }, [load])
  const visitors = (site: Site) => site.visits && 'visitors' in site.visits ? site.visits.visitors : 0
  const sites = [...reading?.sites ?? []].sort((a, b) => visitors(b) - visitors(a))

  return <section className="videos-view" aria-label="Sites">
    <div className="videos-heading"><div><p className="eyebrow">SITES · LAST {DAYS} DAYS</p><h1>Your sites</h1></div>
      <button disabled={busy} onClick={() => void load(true)}>{busy ? 'Reading…' : 'Refresh'}</button></div>
    {error && <p className="error" role="alert">{error}</p>}
    {!reading && busy && <p className="muted" role="status">Asking Vercel and Google. This takes a few seconds…</p>}
    {reading && <p className="muted">Google’s numbers run about 3 days behind. Read {new Date(reading.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.</p>}
    <div className={`site-grid${busy ? ' is-busy' : ''}`}>{sites.map(site => <SiteCard key={site.name} site={site} />)}</div>
  </section>
}

function SiteCard({ site }: { site: Site }) {
  const visits = site.visits && !('error' in site.visits) ? site.visits : null
  const search = 'error' in site.search ? null : site.search
  const week = (from: number, to?: number) => visits!.days.slice(from, to).reduce((sum, item) => sum + item.views, 0)
  const mapErrors = search?.sitemaps.filter(map => map.errors > 0) ?? []
  return <article className="video-card site-card">
    <h2><a href={site.url} target="_blank" rel="noreferrer">{host(site.url)}</a></h2>
    {visits
      ? <Daily title="Visitors" total={visits.visitors} days={visits.days.map(item => ({ date: item.date, value: item.visitors }))}
        note={[`${count(visits.views)} page views`, change(week(-7), week(-14, -7), 'the 7 days before').replace(/^./, 'last 7 days $&')]} />
      : <p className="error">Visitors: {site.visits && 'error' in site.visits ? site.visits.error : 'no Vercel project is set for this site.'}</p>}
    {search
      ? <Daily title="Clicks from Google" total={search.now.clicks} days={search.days.map(item => ({ date: item.date, value: item.clicks }))}
        note={[search.now.impressions ? `Shown ${count(search.now.impressions)} times` : 'Google has no search numbers for this site yet', change(search.now.clicks, search.before.clicks, `the ${DAYS} days before`)]} />
      : <p className="error">Google: {(site.search as Failed).error}</p>}
    {mapErrors.map(map => <p className="post-banner" key={map.url}>⚠ Google found {count(map.errors)} errors in {map.url}</p>)}
    <details className="video-more"><summary>Searches, pages and sources</summary>
      {search && <Top title="Google searches" value="Clicks" rows={search.queries.slice(0, 6).map(row => [row.query, row.clicks])} />}
      {visits && <Top title="Pages" value="Views" rows={visits.pages.map(row => [row.page, row.views])} />}
      {visits && <Top title="Where visitors came from" value="Views" rows={visits.sources.map(row => [row.source, row.views])} />}
    </details>
    <details className="video-more"><summary>Day by day</summary>
      <table className="site-table"><thead><tr><th>Day</th><th>Visitors</th><th>Google clicks</th></tr></thead>
        <tbody>{[...new Set([...visits?.days ?? [], ...search?.days ?? []].map(item => item.date))].sort().reverse().map(date => <tr key={date}>
          <td>{day(date)}</td><td>{visits?.days.find(item => item.date === date)?.visitors ?? '–'}</td><td>{search?.days.find(item => item.date === date)?.clicks ?? '–'}</td></tr>)}</tbody></table>
    </details>
  </article>
}

/** A total with one bar per day. Touch, hover or use the arrow keys to read a day. */
function Daily({ title, total, days, note }: { title: string; total: number; days: { date: string; value: number }[]; note: string[] }) {
  const [at, setAt] = useState<number | null>(null)
  const top = Math.max(1, ...days.map(item => item.value))
  const move = (step: number) => setAt(current => Math.min(days.length - 1, Math.max(0, (current ?? days.length) + step)))
  const picked = at === null ? null : days[at]
  return <div className="site-daily">
    <p className="site-title">{title}</p>
    <p className="site-total">{count(total)}</p>
    <p className="site-note">{note.filter(Boolean).join(' · ')}</p>
    {total > 0 && <>
      <p className="site-readout" aria-live="polite">{picked ? <><strong>{count(picked.value)}</strong> on {day(picked.date)}</> : `Busiest day: ${count(top)}`}</p>
      <div className="site-bars" tabIndex={0} role="group" aria-label={`${title} each day, ${day(days[0].date)} to ${day(days.at(-1)!.date)}. Use the arrow keys to read a day.`}
        onPointerDown={event => pick(event)} onPointerMove={event => pick(event)} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
        onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); move(event.key === 'ArrowLeft' ? -1 : 1) } }}>
        {days.map((item, index) => <span key={item.date} className={index === at ? 'on' : ''}><i style={{ height: `${item.value / top * 100}%` }} /></span>)}
      </div>
      <p className="site-axis"><span>{day(days[0].date)}</span><span>{day(days.at(-1)!.date)}</span></p>
    </>}
  </div>
  function pick(event: React.PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    setAt(Math.min(days.length - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * days.length))))
  }
}

function Top({ title, value, rows }: { title: string; value: string; rows: [string, number][] }) {
  return <table className="site-table"><thead><tr><th>{title}</th><th>{value}</th></tr></thead>
    <tbody>{rows.length ? rows.map(([name, number]) => <tr key={name}><td>{name}</td><td>{count(number)}</td></tr>) : <tr><td colSpan={2}>Nothing yet</td></tr>}</tbody></table>
}
