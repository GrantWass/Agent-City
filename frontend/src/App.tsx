import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, MouseEvent, ReactNode } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Dictation, ReadAloud } from './components/Voice'
import { PickerDialog } from './components/PickerDialog'
import { NotesPanel } from './components/Notes'
import type { Note } from './components/Notes'
import { I80Things } from './components/I80Things'
import { Socca } from './components/Socca'
import { Videos } from './components/Videos'
import type { QueueState } from './components/PostQueue'
import './App.css'

type Provider = { id: string; name: string; available: boolean }
type Project = { id: string; name: string; path: string }
type Session = { model?: string; id: string; title: string; projectId: string; provider: string; status: string; createdAt: string }
type ChatEvent = { id: number; type: 'text' | 'user' | 'tool' | 'status' | 'error' | 'approval'; text?: string; status?: string; approvalId?: string; createdAt: string }
type FolderList = { path: string; parent: string | null; folders: { name: string; path: string }[] }
const names: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }
const defaults: Provider[] = Object.entries(names).map(([id, name]) => ({ id, name, available: false }))

type ModelChoice = { provider: string; id: string; label: string; effort?: string; resolved?: string; current?: string }
// Families only: the laptop relay routes each one to the newest version the account can use.
const fallbackChoices: ModelChoice[] = [
  { provider: 'codex', id: 'astra', label: 'Astra' },
  { provider: 'claude', id: 'opus', label: 'Opus' },
]
const accountDefaults: ModelChoice[] = [
  { provider: 'claude', id: '', label: 'Account default' },
  { provider: 'opencode', id: '', label: 'Account default' },
]

// One-tap starting points on an empty chat. They only fill the composer; you still press send.
const starters: Record<string, { label: string; text: string }[]> = {
  tiktok: [
    { label: 'Plan next week', text: 'Read loop/state/report.md and loop/state/plan.json. Which formats should next week lean into, and why? Propose the plan.json changes before editing.' },
    { label: 'Fresh captions', text: 'Look at the captions in loop/ledger.csv that performed best per loop/state/report.md, then write 5 new caption + pinned-comment pairs per enabled format that invite comments. Show them; don\'t edit files yet.' },
    { label: 'New physics format', text: 'Using docs/winners.md and the reference accounts in loop/state/report.md, suggest one new simulation format we could render with neon_bounce/, with a 1-line hook and how to vet it with --dry.' },
  ],
  socca: [
    { label: 'Next goal pair', text: 'Which goal is next to post for the socca account, and is footage ready for both players? Check data/goals.json and out/.' },
    { label: 'Comment bait', text: 'Write 5 caption variants for the next goal comparison that drive comments (1 or 2 votes, predictions), matching the "Day #N" series style.' },
  ],
  i80things: [
    { label: 'Stories to share', text: 'List recent posts in content/posts with no Instagram post in .cache/social-calls.jsonl, and draft a short share caption for each.' },
    { label: 'Story ideas', text: 'Suggest 5 timely I-80 corridor story ideas for this week (weather, closures, events), each with a headline and the towns it affects.' },
  ],
}
const generalStarters = [
  { label: 'What changed?', text: 'Summarize what changed in this project in the last few days (git log and uncommitted changes) and what looks unfinished.' },
  { label: 'Find a quick win', text: 'Find one small, high-impact improvement in this project I could ship today. Explain it and wait for my go-ahead before editing.' },
]

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    plus: <path d="M12 5v14M5 12h14" />,
    menu: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16" /></>,
    arrow: <path d="M12 19V5m-6 6 6-6 6 6" />,
    model: <><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z" /></>,
    folder: <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
    laptop: <><rect x="5" y="3" width="14" height="13" rx="2" /><path d="M2 20h20l-3-4H5l-3 4Z" /></>,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    chevron: <path d="m9 5 7 7-7 7" />,
    chat: <path d="M21 11a9 9 0 0 1-9 9H4l-2 2V11a9 9 0 0 1 19 0Z" />,
    note: <><path d="M6 3h9l4 4v14H6z" /><path d="M15 3v5h5M9 12h6M9 16h4" /></>,
    video: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m10 8 6 4-6 4Z" /></>,
    ball: <><circle cx="12" cy="12" r="9" /><path d="m12 7 5 4-2 6H9l-2-6 5-4Zm0 0V3m5 8 4-2m-6 8 2 3m-8-3-2 3m0-9L3 9" /></>,
    road: <><path d="m7 3-4 18M17 3l4 18M12 3v3m0 4v4m0 4v3" /></>,
    upload: <><path d="M12 16V4m-5 5 5-5 5 5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>,
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.chat}</svg>
}

export default function App() {
  const [paired, setPaired] = useState(false)
  const [hostname, setHostname] = useState('Your laptop')
  const [providers, setProviders] = useState(defaults)
  const [families, setFamilies] = useState<ModelChoice[]>(fallbackChoices)
  const [projects, setProjects] = useState<Project[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [notes, setNotes] = useState<Note[]>([])
  const [panel, setPanel] = useState<'chat' | 'notes' | 'i80' | 'videos' | 'socca'>(() => {
    // ?panel=socca opens a panel directly (handy as a home-screen bookmark)
    const wanted = new URLSearchParams(window.location.search).get('panel')
    return wanted === 'socca' || wanted === 'videos' || wanted === 'notes' || wanted === 'i80' ? wanted : 'chat'
  })
  const [projectId, setProjectId] = useState('')
  const [provider, setProvider] = useState('codex')
  const [model, setModel] = useState('astra')
  const [agent, setAgent] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [events, setEvents] = useState<ChatEvent[]>([])
  const [draft, setDraft] = useState('')
  const [sends, setSends] = useState(0)
  const sending = sends > 0
  const sendOrder = useRef<Promise<unknown>>(Promise.resolve())
  const sendKey = useRef(0)
  // Shown at once on send, until the relay's own copy arrives. `after` is how many user messages the chat already had.
  const [outgoing, setOutgoing] = useState<{ key: number; chat: string | null; text: string; after: number }[]>([])
  const [error, setError] = useState('')
  const [connection, setConnection] = useState('Connecting')
  const [sidebar, setSidebar] = useState(false)
  const [folderOpen, setFolderOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [picker, setPicker] = useState<'project' | 'model' | null>(null)
  const [folderPath, setFolderPath] = useState('')
  const [folders, setFolders] = useState<FolderList | null>(null)
  const [folderError, setFolderError] = useState('')
  const [folderBusy, setFolderBusy] = useState(false)
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const [reload, setReload] = useState(0)
  const [queueReady, setQueueReady] = useState(0)
  const onQueue = useCallback((state: QueueState) => setQueueReady(state.items.filter(item => !item.done && !item.held && item.url).length), [])
  const bottom = useRef<HTMLDivElement>(null)
  const followOutput = useRef(true)
  const modelChoices = [...accountDefaults, ...families]
  const modelName = (id?: string) => {
    if (!id) return 'Account default'
    const choice = modelChoices.find(item => item.id === id || item.resolved === id)
    return choice?.current || choice?.label || id
  }
  const api = useCallback(async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...init.headers } })
    if (!response.ok) {
      const body = await response.json().catch(() => ({}))
      throw new Error(body.error || `Request failed (${response.status})`)
    }
    return response.status === 204 ? undefined as T : response.json()
  }, [])

  const refresh = useCallback(async () => {
    const [status, projectResult, sessionResult, modelResult, noteResult] = await Promise.all([
      api<{ providers: Provider[]; hostname: string }>('/status'),
      api<{ projects: Project[] }>('/projects'), api<{ sessions: Session[] }>('/sessions'),
      api<Record<string, Omit<ModelChoice, 'provider'>[]>>('/models').catch(() => ({})),
      api<{ notes: Note[] }>('/notes').catch(() => ({ notes: [] })),
    ])
    void api<QueueState>('/tiktok/queue').then(onQueue).catch(() => {})
    const discovered = Object.entries(modelResult).flatMap(([provider, choices]) => choices.map(choice => ({ ...choice, provider })))
    if (discovered.length) setFamilies(discovered)
    setProviders(status.providers); setHostname(status.hostname); setProjects(projectResult.projects); setSessions(sessionResult.sessions); setNotes(noteResult.notes)
    setProjectId(current => current || projectResult.projects[0]?.id || '')
    setPaired(true); setConnection('Connected'); setError('')
  }, [api, onQueue])
  useEffect(() => { void refresh().catch(e => { setError(e.message); setConnection('Offline') }) }, [refresh, reload])

  useEffect(() => {
    const timer = setInterval(() => { void api<{ sessions: Session[] }>('/sessions').then(result => setSessions(result.sessions)).catch(() => {}) }, 5000)
    return () => clearInterval(timer)
  }, [api])

  useEffect(() => {
    setEvents([]); setSession(null); setDecisions({}); followOutput.current = true
    if (!selected || !paired) return
    const controller = new AbortController()
    let lastId = 0
    let retryTimer: ReturnType<typeof setTimeout>
    async function stream() {
      try {
        const response = await fetch(`/api/sessions/${selected}/events?after=${lastId}`, { signal: controller.signal })
        if (response.status === 404) { setSelected(null); setError('This chat is no longer available. Start a new chat to continue.'); return }
        if (!response.ok || !response.body) throw new Error(`Connection failed (${response.status})`)
        setConnection('Connected')
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
          let end: number
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2)
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
            if (!data) continue
            const event: ChatEvent = JSON.parse(data)
            if (event.id <= lastId) continue
            lastId = event.id
            setEvents(current => [...current, event])
            if (event.type === 'status' && event.status) {
              setSession(current => current ? { ...current, status: event.status! } : current)
              void api<{ sessions: Session[] }>('/sessions').then(result => setSessions(result.sessions)).catch(() => {})
            }
          }
        }
        if (!controller.signal.aborted) throw new Error('Connection interrupted')
      } catch {
        if (!controller.signal.aborted) { setConnection('Reconnecting'); retryTimer = setTimeout(stream, 2000) }
      }
    }
    void api<{ session: Session; events: ChatEvent[] }>(`/sessions/${selected}`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setSession(result.session); setEvents(result.events)
      lastId = result.events.at(-1)?.id || 0
      void stream()
    }).catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => { controller.abort(); clearTimeout(retryTimer) }
  }, [selected, paired, api, reload])

  const userMessages = events.filter(event => event.type === 'user').length
  const unconfirmed = outgoing.filter(item => item.chat === selected && userMessages <= item.after)
  const showOutgoing = unconfirmed.length > 0
  useEffect(() => {
    setOutgoing(current => current.some(item => item.chat === selected && userMessages > item.after)
      ? current.filter(item => item.chat !== selected || userMessages <= item.after) : current)
  }, [selected, userMessages])

  useEffect(() => { if (followOutput.current) bottom.current?.scrollIntoView({ behavior: 'instant', block: 'end' }) }, [events, outgoing])
  const activeProject = projects.find(p => p.id === (session?.projectId || projectId))
  const busy = sending || session?.status === 'running' || session?.status === 'awaiting_approval'
  const newChat = () => { setPanel('chat'); setSelected(null); setSession(null); setEvents([]); setDraft(''); setError(''); setSidebar(false); void refresh().catch(e => setError(e.message)) }
  // Prefill a new chat, in the given repo when there is one (registering it as a project if needed); the user still presses send.
  const ask = (text: string, repo?: string) => {
    setDraft(text); setSelected(null); setSession(null); setEvents([]); setPanel('chat'); setError(''); setSidebar(false)
    if (!repo) return
    const match = projects.find(p => p.path === repo)
    if (match) { setProjectId(match.id); return }
    setProjectId('') // never send a repo-specific prompt to whichever project happened to be selected
    void api<Project>('/projects', { method: 'POST', body: JSON.stringify({ path: repo }) })
      .then(project => { setProjects(current => [...current.filter(p => p.id !== project.id), project]); setProjectId(project.id) })
      .catch(e => setError(`Couldn't add ${repo} as a project: ${(e as Error).message}`))
  }
  const waiting = sessions.filter(item => item.status === 'awaiting_approval').length
  const working = sessions.filter(item => item.status === 'running').length
  useEffect(() => { document.title = waiting ? `(${waiting}) Approval needed · Agent City` : working ? `Working… · Agent City` : 'Agent City' }, [waiting, working])
  const projectStarters = [...(starters[(activeProject?.path.split('/').pop() || '').toLowerCase()] || []), ...generalStarters]
  const askNote = (note: Note) => { setDraft(note.text); setSelected(null); setSession(null); setEvents([]); setPanel('chat'); setError(''); setSidebar(false) }
  // Blurring the message box brings the bottom nav back and moves these buttons mid-press, which loses the click.
  const keepFocus = (event: MouseEvent) => event.preventDefault()
  async function submit(event: FormEvent) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || (!selected && sending)) return
    followOutput.current = true
    const key = ++sendKey.current
    const chat = selected
    setSends(count => count + 1); setError(''); setDraft('')
    setOutgoing(current => [...current, { key, chat, text, after: userMessages + current.filter(item => item.chat === chat && userMessages <= item.after).length }])
    // One request at a time keeps quick follow-ups in the order they were typed.
    const delivery = sendOrder.current.then(async () => {
      let id = chat
      if (!id) {
        const result = await api<{ session: Session }>('/sessions', { method: 'POST', body: JSON.stringify({ projectId, provider, ...(model.trim() ? { model: model.trim() } : {}), ...(provider === 'opencode' && agent.trim() ? { agent: agent.trim() } : {}) }) })
        id = result.session.id; setSelected(id); setSession(result.session)
        setOutgoing(current => current.map(item => item.key === key ? { ...item, chat: result.session.id } : item))
        setSessions(current => [result.session, ...current])
      }
      await api(`/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ text }) })
    })
    sendOrder.current = delivery.catch(() => {})
    try { await delivery } catch (e) {
      setOutgoing(current => {
        const failed = current.find(item => item.key === key)
        return current.filter(item => item.key !== key).map(item => failed && item.chat === failed.chat && item.key > key ? { ...item, after: item.after - 1 } : item)
      })
      setDraft(current => current ? `${text}\n\n${current}` : text); setError((e as Error).message)
    } finally { setSends(count => count - 1) }
  }
  async function browse(path = '') {
    setFolderBusy(true); setFolderError('')
    try { const result = await api<FolderList>(path ? `/folders?path=${encodeURIComponent(path)}` : '/folders'); setFolders(result); setFolderPath(result.path) }
    catch (e) { setFolderError((e as Error).message) } finally { setFolderBusy(false) }
  }
  async function addProject() {
    setFolderBusy(true); setFolderError('')
    try {
      const result = await api<Project | { project: Project }>('/projects', { method: 'POST', body: JSON.stringify({ path: folderPath }) })
      const project = 'project' in result ? result.project : result
      setProjects(current => [...current.filter(p => p.id !== project.id), project]); setProjectId(project.id); if (selected) { setSelected(null); setSession(null); setEvents([]) } setFolderOpen(false)
    } catch (e) { setFolderError((e as Error).message) } finally { setFolderBusy(false) }
  }
  async function decide(approvalId: string, decision: string) {
    setDecisions(current => ({ ...current, [approvalId]: 'Sending…' }))
    try { await api(`/sessions/${selected}/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: JSON.stringify({ decision }) }); setDecisions(current => ({ ...current, [approvalId]: decision === 'allow' ? 'Allowed' : 'Denied' })) }
    catch (e) { setError((e as Error).message); setDecisions(current => { const next = { ...current }; delete next[approvalId]; return next }) }
  }
  // Coalesce streamed chunks into markdown blocks without hiding tool or approval events.
  const pendingApprovals = new Set<string>()
  for (const event of events) {
    if (event.type === 'approval' && event.approvalId) pendingApprovals.add(event.approvalId)
    if (event.type === 'status' && event.approvalId) pendingApprovals.delete(event.approvalId)
    if (event.type === 'status' && (event.status === 'idle' || event.status === 'error')) pendingApprovals.clear()
  }
  const rows: ChatEvent[] = []
  // A message sent mid-reply arrives between two pieces of the same paragraph; keep that paragraph whole.
  let paragraph: ChatEvent | undefined
  for (const event of events) {
    if (event.type === 'status') { paragraph = undefined; continue }
    if (event.type === 'text' && paragraph) {
      paragraph.text = (paragraph.text || '') + (event.text || '')
      if (paragraph.text.endsWith('\n\n')) paragraph = undefined
      continue
    }
    const previous = rows.at(-1)
    if (event.type === 'text' && previous?.type === 'text') previous.text = (previous.text || '') + (event.text || '')
    else rows.push({ ...event })
    if (event.type !== 'user') paragraph = event.type === 'text' && !rows.at(-1)!.text?.endsWith('\n\n') ? rows.at(-1) : undefined
  }


  const awaitingAnswer = (item: ChatEvent) => !!item.approvalId && !decisions[item.approvalId] && pendingApprovals.has(item.approvalId) && session?.status === 'awaiting_approval'
  return <div className="app-shell">
    {sidebar && <button className="sidebar-scrim" aria-label="Close navigation" onClick={() => setSidebar(false)} />}
    <aside id="chat-sidebar" className={`sidebar ${sidebar ? 'is-open' : ''}`} aria-label="Chats">
      <div className="sidebar-brand"><strong>Agent City</strong><button className="icon-button mobile-only" onClick={() => setSidebar(false)} aria-label="Close navigation"><Icon name="close" /></button></div>
      <button className="new-chat" onClick={newChat}><Icon name="plus" size={18} /> New chat <span>↗</span></button>
      <div className="sidebar-heading">YOUR CHATS <span>{sessions.length}</span></div>
      <nav className="chat-list">{sessions.length === 0 && <p className="empty-list">A little space for your next big idea.</p>}{sessions.map(item => <div key={item.id} className="chat-row"><button className={`chat-link ${selected === item.id ? 'selected' : ''}`} onClick={() => { setPanel('chat'); setSelected(item.id); setSidebar(false); setError('') }}><Icon name="chat" size={16} /><span><strong>{item.title || 'New chat'}</strong><small>{modelName(item.model) || names[item.provider] || item.provider} · {projects.find(p => p.id === item.projectId)?.name || 'Project'}</small></span>{item.status === 'running' && <small>Working</small>}{item.status === 'awaiting_approval' && <small>Approval</small>}</button><button className="delete-chat icon-button" aria-label={`Delete chat: ${item.title}`} onClick={() => setDeleteTarget(item)} title="Delete chat">×</button></div>)}</nav>
      <div className="laptop-card"><Icon name="laptop" /><div><strong>{hostname}</strong><span>{connection}</span></div><button className="icon-button" aria-label="Reconnect to laptop" title="Reconnect" onClick={() => setReload(r => r + 1)}>↻</button></div>
    </aside>
    <main className="workspace">
      <header className="topbar"><button className="icon-button" aria-label="Toggle chat history" aria-expanded={sidebar} aria-controls="chat-sidebar" onClick={() => setSidebar(!sidebar)}><Icon name="menu" /></button><div className="breadcrumb">{panel === 'videos' ? <><span>Workspace</span><span className="crumb-slash">/</span><strong>Videos</strong></> : panel === 'socca' ? <><span>Workspace</span><span className="crumb-slash">/</span><strong>Socca</strong></> : panel === 'notes' ? <><span>Workspace</span><span className="crumb-slash">/</span><strong>Notes</strong></> : panel === 'i80' ? <><span>Workspace</span><span className="crumb-slash">/</span><strong>I-80 Things</strong></> : <><span>{session ? names[session.provider] || session.provider : 'Your workspace'}</span>{activeProject && <><span className="crumb-slash">/</span><strong>{activeProject.name}</strong></>}</>}</div></header>
      {panel === 'videos' ? <Videos api={api} onAsk={ask} onQueue={onQueue} /> : panel === 'socca' ? <Socca api={api} /> : panel === 'notes' ? <NotesPanel notes={notes} setNotes={setNotes} api={api} onAsk={askNote} /> : panel === 'i80' ? <I80Things api={api} onAsk={ask} /> : <>
      <div className={`conversation ${selected || showOutgoing ? 'has-chat' : ''}`} onScroll={event => { const pane = event.currentTarget; followOutput.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 100 }}>
        {!selected && !showOutgoing && <section className="starters" aria-label="Suggestions">
          {waiting > 0 && <button type="button" className="starter-alert" onClick={() => { const first = sessions.find(item => item.status === 'awaiting_approval'); if (first) { setSelected(first.id) } }}>{waiting === 1 ? 'A chat is waiting for your approval' : `${waiting} chats are waiting for your approval`} →</button>}
          {queueReady > 0 && <button type="button" className="starter-alert" onClick={() => setPanel('videos')}>{queueReady} TikTok {queueReady === 1 ? 'clip' : 'clips'} waiting to post →</button>}
          <p className="eyebrow">START WITH{activeProject ? ` · ${activeProject.name.toUpperCase()}` : ''}</p>
          <div className="starter-grid">{projectStarters.map(item => <button type="button" key={item.label} onClick={() => { setDraft(item.text); document.getElementById('message')?.focus() }}><strong>{item.label}</strong><small>{item.text}</small></button>)}</div>
        </section>}
        {(selected || showOutgoing) && <section className="messages" aria-label="Conversation" aria-live="polite">{rows.map(item => item.type === 'user' ? <div key={item.id} className="user-message"><p>{item.text}</p></div> : item.type === 'text' ? <div key={item.id} className="assistant-message"><div className="markdown"><Markdown remarkPlugins={[remarkGfm]}>{item.text || ''}</Markdown>{!busy && <ReadAloud text={item.text || ''} />}</div></div> : item.type === 'tool' ? <details key={item.id} className="tool-event"><summary><span className="tool-dot" />{item.text?.trim().split('\n')[0] || 'Working in your project'}</summary><pre>{item.text}</pre></details> : item.type === 'approval' ? !awaitingAnswer(item) ? <details key={item.id} className="tool-event"><summary><span className="tool-dot" />{(item.approvalId && decisions[item.approvalId]) || 'Permission'} · {item.text?.trim().split('\n')[0]}</summary><pre>{item.text}</pre></details> : <div key={item.id} className="approval-card"><p className="eyebrow">YOUR APPROVAL</p><strong>Permission to continue</strong><pre>{item.text}</pre><div className="approval-actions"><button onClick={() => void decide(item.approvalId!, 'deny')}>Deny</button><button className="primary" onClick={() => void decide(item.approvalId!, 'allow')}>Allow once</button></div></div> : <div key={item.id} className="error event-error" role="alert">{item.text}</div>)}{unconfirmed.map(item => <div key={`sending-${item.key}`} className="user-message"><p>{item.text}</p></div>)}{busy && <div className="working"><span className="spinner" />{session?.status === 'awaiting_approval' ? 'Waiting for your approval' : `${names[session?.provider || provider]} is working`}</div>}<div ref={bottom} /></section>}
      </div>
      <div className="composer-area">{error && <div className="error composer-error" role="alert"><span>{error}</span><button className="text-button" onClick={() => setError('')}>Dismiss</button></div>}{connection !== 'Connected' && <div className="connection-banner">Reconnecting to your laptop. Work continues while this page is disconnected.<button className="text-button" onClick={() => setReload(r => r + 1)}>Retry</button></div>}<form className="composer" onSubmit={submit}><label className="sr-only" htmlFor="message">Message your coding agent</label><textarea id="message" value={draft} onChange={e => setDraft(e.target.value)} placeholder={selected ? 'Send a follow-up…' : 'Describe what you’d like to build…'} rows={3} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }} /><div className="composer-bottom" onMouseDown={keepFocus}><button type="button" className="composer-picker icon-button" aria-label={`Choose project${activeProject ? `: ${activeProject.name}` : ''}`} title={activeProject?.path || 'Choose project'} aria-haspopup="dialog" onClick={() => setPicker('project')}><Icon name="folder" size={19} /></button><button type="button" className="composer-picker model-picker" aria-label={`Choose model: ${modelName(session?.model || model)}`} aria-haspopup="dialog" onClick={() => setPicker('model')}><Icon name="model" size={18} /><span>{modelName(session?.model || model)}</span></button><Dictation key={selected || "new"} onText={text => setDraft(current => `${current}${current ? " " : ""}${text}`)} /><div className="send-actions">{busy && selected && <button className="send-button stop" type="button" aria-label="Stop agent" onClick={() => void api(`/sessions/${selected}/stop`, { method: 'POST' }).catch(e => setError(e.message))}><span /></button>}{(!busy || !selected || draft.trim()) && <button className="send-button" type="submit" aria-label="Send message" onClick={() => document.getElementById('message')?.blur()} disabled={!draft.trim() || (!selected && (sending || !projectId || !providers.find(p => p.id === provider)?.available))}><Icon name="arrow" /></button>}</div></div></form><p className="composer-note">Runs on your laptop. Changes stay in your project.<span>⌘ / Ctrl + Enter to send</span></p></div>
      </>}
      <nav className="bottom-nav" aria-label="Workspace sections">
        {([
          { id: 'chat', label: 'Chat', icon: 'chat' },
          { id: 'notes', label: 'Notes', icon: 'note' },
          { id: 'socca', label: 'Socca', icon: 'ball' },
          { id: 'videos', label: 'Videos', icon: 'video' },
          { id: 'i80', label: 'I-80 Things', icon: 'road' },
        ] as const).map(tab => <button
          key={tab.id}
          type="button"
          className={`bottom-nav-item ${panel === tab.id ? 'is-active' : ''}`}
          aria-current={panel === tab.id ? 'page' : undefined}
          onClick={() => { setPanel(tab.id); setSidebar(false); setError('') }}
        ><span className="nav-icon"><Icon name={tab.icon} size={21} />{(tab.id === 'chat' ? waiting : tab.id === 'videos' ? queueReady : 0) > 0 && <span className={`nav-badge${tab.id === 'chat' ? ' urgent' : ''}`} aria-label={tab.id === 'chat' ? `${waiting} awaiting approval` : `${queueReady} clips to post`}>{tab.id === 'chat' ? waiting : queueReady}</span>}</span><span>{tab.label}</span></button>)}
      </nav>
    </main>
    {deleteTarget && <PickerDialog title="Delete chat?" onClose={() => { if (!deleting) setDeleteTarget(null) }}><p>Delete “{deleteTarget.title}” from Agent City? If it is running, its agent will be stopped. Project files are kept.</p><div className="approval-actions"><button disabled={deleting} onClick={() => setDeleteTarget(null)}>Cancel</button><button className="primary" disabled={deleting} onClick={async () => { setDeleting(true); try { await api(`/sessions/${deleteTarget.id}`, { method: 'DELETE' }); setSessions(current => current.filter(item => item.id !== deleteTarget.id)); if (selected === deleteTarget.id) { setSelected(null); setSession(null); setEvents([]) } setDeleteTarget(null) } catch (error) { setError((error as Error).message); setDeleteTarget(null) } finally { setDeleting(false) } }}>{deleting ? 'Deleting…' : 'Delete chat'}</button></div></PickerDialog>}
    {picker && <PickerDialog title={picker === 'project' ? 'Choose a project' : 'Choose a model'} onClose={() => setPicker(null)}>
      {selected && <p className="muted">Choosing a different {picker} starts a new chat. Your current chat stays in the sidebar.</p>}
      {picker === 'project' ? <>
        <div className="picker-options">{projects.map(project => <button type="button" key={project.id} aria-pressed={activeProject?.id === project.id} onClick={() => { if (selected && session?.projectId !== project.id) { setSelected(null); setSession(null); setEvents([]) } setProjectId(project.id); setPicker(null) }}><Icon name="folder" size={20} /><span><strong>{project.name}</strong><small>{project.path}</small></span>{activeProject?.id === project.id && <span aria-hidden="true">✓</span>}</button>)}</div>
        {projects.length === 0 && <p className="muted">Add a folder from your laptop to get started.</p>}
        <button type="button" className="primary" onClick={() => { setPicker(null); setFolderOpen(true); void browse() }}><Icon name="plus" size={18} /> Add folder</button>
      </> : <div className="picker-options">{providers.map(p => <div key={p.id}><p className="picker-group">{p.name}</p>{modelChoices.filter(choice => choice.provider === p.id).map(choice => {
        const active = session ? session.model ?? '' : model
        const chosen = (active === choice.id || (!!choice.resolved && active === choice.resolved)) && (session?.provider ?? provider) === choice.provider
        return <button type="button" key={`${choice.provider}-${choice.id}`} disabled={!p.available} aria-pressed={chosen} onClick={() => {
          if (selected && !chosen) { setProjectId(session?.projectId || projectId); setSelected(null); setSession(null); setEvents([]) }
          setModel(choice.id); setProvider(choice.provider); setPicker(null)
        }}><Icon name="model" size={18} /><span><strong>{choice.label}</strong><small>{choice.id ? [choice.current ? `Newest: ${choice.current}` : 'Newest available', choice.effort && `${choice.effort} effort`].filter(Boolean).join(' · ') : 'Uses your CLI configuration'}{!p.available ? ' · not installed' : ''}</small></span>{chosen && <span aria-hidden="true">✓</span>}</button>
      })}</div>)}{provider === 'opencode' && !selected && <label className="agent-option">OpenCode agent<input value={agent} onChange={e => setAgent(e.target.value)} placeholder="build" /></label>}</div>}
    </PickerDialog>}
    {folderOpen && <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) setFolderOpen(false) }}><section className="folder-modal" role="dialog" aria-modal="true" aria-labelledby="folder-title" onKeyDown={e => { if (e.key === 'Escape') setFolderOpen(false) }}><div className="modal-header"><h2 id="folder-title">Choose a project folder</h2><button className="icon-button" onClick={() => setFolderOpen(false)} aria-label="Close folder picker"><Icon name="close" /></button></div><p className="muted">Browse folders on {hostname}.</p><form className="folder-path-form" onSubmit={e => { e.preventDefault(); void browse(folderPath) }}><label className="sr-only" htmlFor="folder-path">Folder path on laptop</label><input autoFocus id="folder-path" value={folderPath} onChange={e => setFolderPath(e.target.value)} placeholder="/Users/you/Projects" /><button type="submit" disabled={folderBusy}>Go</button></form><div className="folder-list">{folders?.parent && <button disabled={folderBusy} onClick={() => void browse(folders.parent!)}>↑ Parent folder</button>}{folders?.folders.map(folder => <button key={folder.path} disabled={folderBusy} onClick={() => void browse(folder.path)}><Icon name="folder" size={18} /><span>{folder.name}</span><Icon name="chevron" size={16} /></button>)}{folders && folders.folders.length === 0 && <p className="muted">No subfolders. You can use this folder.</p>}</div>{folderError && <p className="error" role="alert">{folderError}</p>}<button className="primary use-folder" disabled={!folderPath || folderBusy} onClick={() => void addProject()}>{folderBusy ? 'Loading…' : 'Use this folder'}</button></section></div>}
  </div>
}
