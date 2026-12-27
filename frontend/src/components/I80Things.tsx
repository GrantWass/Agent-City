import { useCallback, useEffect, useState } from 'react'

export type I80GroupSuggestion = {
  id: string
  name: string
  url: string
  access: string
  members: number | null
  area: string
  priority: number
  status: string
  note: string
  reason: string
}

export type I80Upload = {
  slug: string
  title: string
  dek: string
  date: string
  updated: string | null
  city: string
  topics: string[]
  tags: string[]
  url: string
  activityAt: string
  instagram: {
    posted: boolean
    postedAt: string | null
    url: string
    direct: boolean
    mediaId: string | null
    imageUrl: string
    captionUrl: string
  }
  facebook: { posted: boolean; postedAt: string | null }
  groups: I80GroupSuggestion[]
}

type I80Response = {
  configured: boolean
  repo: string | null
  site: string
  instagramUrl: string
  posts: I80Upload[]
  social?: { lastRun: string; ok: boolean; failingSince: string | null; failedRuns: number; errors: { platform: string; message: string }[]; hint: string } | null
}

function day(value: string | null) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function relative(value: string | null) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60_000))
  if (minutes < 60) return `${minutes || 1}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d ago`
  return day(value)
}

function place(city: string) {
  if (!city || city === 'statewide') return 'Statewide'
  return city.replace(/-/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

function memberCount(value: number | null) {
  if (!value) return ''
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}K members`
  return `${value} members`
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  return <button type="button" className="text-button" onClick={async () => {
    try { await navigator.clipboard.writeText(url); setCopied(true); window.setTimeout(() => setCopied(false), 1600) }
    catch { window.prompt('Copy story link', url) }
  }}>{copied ? 'Copied ✓' : 'Copy link'}</button>
}

export function I80Things({ api, onAsk }: { api: <T,>(path: string, init?: RequestInit) => Promise<T>; onAsk?: (text: string, repo?: string) => void }) {
  const [unshared, setUnshared] = useState(false)
  const [data, setData] = useState<I80Response | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try { setData(await api<I80Response>('/i80/uploads')) }
    catch (e) { setError((e as Error).message) }
    finally { setLoading(false) }
  }, [api])

  useEffect(() => { void load() }, [load])

  return <section className="i80-view" aria-label="I-80 Things recent uploads">
    <div className="i80-content">
      <div className="i80-heading">
        <p className="eyebrow">I-80 THINGS</p>
        <h1>Recent uploads</h1>
        <p className="muted">Stories published to the corridor desk, with the story link, the Instagram account and the Facebook groups worth sharing next.</p>
      </div>

      {loading && <p className="muted i80-status">Reading the i80things folder…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {data && !data.configured && <div className="i80-empty">
        <strong>No i80things checkout found.</strong>
        <p>Agent City looks for a sibling <code>i80things</code> folder, a registered project named i80things, or <code>I80THINGS_DIR</code>.</p>
        <p className="muted">Add the repo as a project, or set <code>I80THINGS_DIR=/absolute/path/to/i80things</code> and restart the relay.</p>
      </div>}

      {data?.social && !data.social.ok && <div className="post-banner" role="alert">
        <strong>Automatic Instagram and Facebook posting is failing{data.social.failingSince ? ` — every daily run since ${day(data.social.failingSince)}` : ''}.</strong>
        <p>The daily desk publishes stories, then posts the lead one to Instagram and the Facebook Page. That step has failed {data.social.failedRuns} {data.social.failedRuns === 1 ? 'run' : 'runs'} in a row (last run {day(data.social.lastRun)}).</p>
        {data.social.errors.length > 0 && <pre className="post-log">{[...new Set(data.social.errors.map(error => `${error.platform}: ${error.message}`))].join('\n')}</pre>}
        {data.social.hint && <p>{data.social.hint}</p>}
        <p className="muted">Once the token works, the next daily run posts again. Missed stories can be posted one at a time with <code>npm run social:daily -- --slug &lt;slug&gt; --publish</code>.</p>
      </div>}

      {data?.configured && <>
        <div className="i80-toolbar">
          <span>{data.posts.length} recent {data.posts.length === 1 ? 'story' : 'stories'}{data.posts.some(post => !post.instagram.posted) ? ` · ${data.posts.filter(post => !post.instagram.posted).length} not on Instagram` : ''}</span>
          <div className="i80-toolbar-links">
            <a href={data.site} target="_blank" rel="noreferrer">Open site ↗</a>
            <a href={data.instagramUrl} target="_blank" rel="noreferrer">Instagram ↗</a>
            <label className="i80-filter"><input type="checkbox" checked={unshared} onChange={event => setUnshared(event.target.checked)} /> Not on Instagram yet</label>
            <button type="button" className="text-button" onClick={() => void load()} disabled={loading}>Refresh</button>
          </div>
        </div>

        {data.posts.length === 0 && <p className="muted i80-status">No published stories yet.</p>}

        <div className="i80-list">
          {data.posts.filter(post => !unshared || !post.instagram.posted).map(post => <article className="i80-card" key={post.slug}>
            <div className="i80-card-meta">
              <span className="i80-city">{place(post.city)}</span>
              <time dateTime={post.date} title={new Date(post.date).toLocaleString()}>{day(post.date)}</time>
            </div>
            <h2>{post.title}</h2>
            {post.dek && <p className="i80-dek">{post.dek}</p>}

            <div className="i80-links">
              <a className="i80-primary-link" href={post.url} target="_blank" rel="noreferrer">Read story ↗</a>
              <a href={post.instagram.url} target="_blank" rel="noreferrer" title={post.instagram.direct ? 'Open the Instagram post' : 'Open the I-80 Things Instagram profile — no direct post link was recorded for this upload'}>{post.instagram.direct ? 'Instagram post ↗' : 'Instagram profile ↗'}</a>
              <a className="i80-muted-link" href={post.instagram.captionUrl} target="_blank" rel="noreferrer">Caption</a>
              <CopyLink url={post.url} />
              <span className={`i80-badge ${post.instagram.posted ? 'posted' : ''}`}>
                {post.instagram.posted
                  ? `Instagram · ${relative(post.instagram.postedAt || post.date)}`
                  : 'No Instagram post logged'}
              </span>
            </div>

            <div className="i80-groups">
              <p className="eyebrow">SUGGESTED GROUPS</p>
              {post.groups.length === 0
                ? <p className="i80-no-groups">No strong group match. Share this one as an answer in a relevant thread instead of a fresh post.</p>
                : <ul>{post.groups.map(group => <li key={group.id}>
                  <a href={group.url} target="_blank" rel="noreferrer">
                    <span className="i80-group-top"><strong>{group.name}</strong><span className="i80-group-meta">{group.access}{memberCount(group.members) ? ` · ${memberCount(group.members)}` : ''}</span></span>
                    <span className="i80-group-reason">{group.reason}</span>
                    {group.note && <span className="i80-group-note">{group.note}</span>}
                  </a>
                </li>)}</ul>}
              <p className="i80-rule">Share from the Page. Two groups a day, maximum — never the same story in more than four.</p>
              {onAsk && <button type="button" className="text-button" onClick={() => onAsk(`Draft a short, non-spammy Facebook group post for the i80things story "${post.title}" (content/posts/${post.slug}.mdx, ${post.url}). Lead with what locals need to know, end with the link. Give one version per suggested group: ${post.groups.map(group => group.name).join('; ') || 'a general Nebraska audience'}. Don't edit files.`, data.repo || undefined)}>Ask an agent to draft group posts →</button>}
            </div>
          </article>)}
        </div>
      </>}
    </div>
  </section>
}
