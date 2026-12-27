import { useState } from 'react'
import type { FormEvent } from 'react'
import { PickerDialog } from './PickerDialog'

export type Note = { id: string; text: string; createdAt: string; updatedAt: string }
function when(value: string) {
  const date = new Date(value)
  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60_000))
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d ago`
  return date.toLocaleDateString()
}
export function NotesPanel({ notes, setNotes, api, onAsk }: {
  notes: Note[]
  setNotes: (update: (current: Note[]) => Note[]) => void
  api: <T,>(path: string, init?: RequestInit) => Promise<T>
  onAsk: (note: Note) => void
}) {
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Note | null>(null)
  const [deleting, setDeleting] = useState(false)
  async function add(event: FormEvent) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true); setError('')
    try {
      const { note } = await api<{ note: Note }>('/notes', { method: 'POST', body: JSON.stringify({ text }) })
      setNotes(current => [note, ...current]); setDraft('')
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  async function save(id: string) {
    const text = editingText.trim()
    if (!text || busy) return
    setBusy(true); setError('')
    try {
      const { note } = await api<{ note: Note }>(`/notes/${id}`, { method: 'PATCH', body: JSON.stringify({ text }) })
      setNotes(current => current.map(item => item.id === note.id ? note : item))
      setEditing(null); setEditingText('')
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  async function remove(id: string) {
    setDeleting(true); setError('')
    try {
      await api(`/notes/${id}`, { method: 'DELETE' })
      setNotes(current => current.filter(note => note.id !== id))
      if (editing === id) { setEditing(null); setEditingText('') }
      setDeleteTarget(null)
    } catch (e) { setError((e as Error).message); setDeleteTarget(null) } finally { setDeleting(false) }
  }
  return <section className="notes-view" aria-label="Notes">
    <div className="notes-content">
      <div className="notes-heading">
        <p className="eyebrow">YOUR NOTES</p>
        <h1>Things to ask later</h1>
        <p className="muted">Prompts and follow-ups, saved on your laptop.</p>
      </div>
      <form className="note-composer" onSubmit={add}>
        <label className="sr-only" htmlFor="note-draft">New note</label>
        <textarea id="note-draft" value={draft} onChange={event => setDraft(event.target.value)} rows={3} maxLength={20_000} placeholder="What do you want to remember to ask?" />
        <div className="note-actions">
          <small>{draft.length}/20000</small>
          <button className="primary" type="submit" disabled={!draft.trim() || busy}>{busy ? 'Saving…' : 'Add note'}</button>
        </div>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="note-list">
        {notes.length === 0 && <p className="muted note-empty">No notes yet. Save the next thing you want to ask.</p>}
        {notes.map(note => <article className="note-card" key={note.id}>
          {editing === note.id ? <>
            <textarea className="note-edit" value={editingText} onChange={event => setEditingText(event.target.value)} rows={Math.min(12, Math.max(3, Math.ceil(editingText.length / 70)))} maxLength={20_000} autoFocus />
            <div className="note-actions">
              <small>{editingText.length}/20000</small>
              <div className="note-buttons">
                <button type="button" disabled={busy} onClick={() => { setEditing(null); setEditingText('') }}>Cancel</button>
                <button type="button" className="primary" disabled={!editingText.trim() || busy} onClick={() => void save(note.id)}>{busy ? 'Saving…' : 'Save'}</button>
              </div>
            </div>
          </> : <>
            <p className="note-text">{note.text}</p>
            <div className="note-meta">
              <small title={new Date(note.updatedAt).toLocaleString()}>{when(note.updatedAt)}</small>
              <div className="note-buttons">
                <button type="button" className="text-button" onClick={() => onAsk(note)}>Ask this</button>
                <button type="button" className="text-button" onClick={() => { setEditing(note.id); setEditingText(note.text) }}>Edit</button>
                <button type="button" className="text-button danger" onClick={() => setDeleteTarget(note)}>Delete</button>
              </div>
            </div>
          </>}
        </article>)}
      </div>
    </div>
    {deleteTarget && <PickerDialog title="Delete note?" onClose={() => { if (!deleting) setDeleteTarget(null) }}>
      <p>Delete this note? This cannot be undone.</p>
      <blockquote className="note-preview">{deleteTarget.text}</blockquote>
      <div className="approval-actions">
        <button type="button" disabled={deleting} onClick={() => setDeleteTarget(null)}>Cancel</button>
        <button type="button" className="primary" disabled={deleting} onClick={() => void remove(deleteTarget.id)}>{deleting ? 'Deleting…' : 'Delete note'}</button>
      </div>
    </PickerDialog>}
  </section>
}
