import { Crepe } from '@milkdown/crepe'
import '@milkdown/crepe/theme/classic.css'
import { NotesDatabase, type Note, type NoteFormat } from './database'
import { readLocalSnapshot, writeLocalSnapshot } from './opfs'
import { SyncClient } from './sync'
import './style.css'

const apiUrl = import.meta.env.VITE_SYNC_API_URL || 'https://notes-api.bur.gy'
const sync = new SyncClient(apiUrl)
const app = requiredElement<HTMLDivElement>('#app')

app.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <a href="/notes/" aria-label="Notes home">notes</a>
        <span class="status-dot" aria-hidden="true"></span>
      </div>
      <div class="sidebar-actions">
        <button id="new-note" class="primary">New note</button>
        <button id="sync-now" class="icon-button" title="Sync now" aria-label="Sync now">
          <span aria-hidden="true">↻</span>
        </button>
      </div>
      <nav id="note-list" aria-label="Notes"></nav>
      <div class="sidebar-footer">
        <button id="sign-in">Sign in with Google</button>
        <span id="identity">Local only</span>
      </div>
    </aside>
    <main>
      <header class="toolbar">
        <input id="title" aria-label="Note title" placeholder="Untitled note" autocomplete="off">
        <select id="format" aria-label="Note format">
          <option value="markdown">Markdown</option>
          <option value="org">Org mode</option>
        </select>
        <button id="delete-note" class="danger-link">Delete</button>
      </header>
      <div id="editor"></div>
      <textarea id="org-editor" aria-label="Org mode note" spellcheck="true"></textarea>
      <footer class="status-bar">
        <span id="save-status">Opening SQLite…</span>
        <span id="sync-status">Not signed in</span>
      </footer>
    </main>
  </div>
`

const newButton = requiredButton('#new-note')
const syncButton = requiredButton('#sync-now')
const deleteButton = requiredButton('#delete-note')
const signInButton = requiredButton('#sign-in')
const titleInput = requiredInput('#title')
const formatInput = requiredSelect('#format')
const list = requiredElement<HTMLElement>('#note-list')
const editorRoot = requiredElement<HTMLElement>('#editor')
const orgEditor = requiredElement<HTMLTextAreaElement>('#org-editor')
const saveStatus = requiredElement<HTMLElement>('#save-status')
const syncStatus = requiredElement<HTMLElement>('#sync-status')
const identity = requiredElement<HTMLElement>('#identity')

let editor: Crepe | undefined
let database: NotesDatabase
let activeNote: Note
let saveTimer: number | undefined
let remoteEtag: string | undefined
let dirty = false
let saving = false

async function start() {
  try {
    const snapshot = await readLocalSnapshot()
    database = await NotesDatabase.open(snapshot)
    const notes = database.list()
    activeNote = notes[0] ?? database.create('Getting started', 'markdown', welcomeText)
    await persist()
    renderNotes()
    await openNote(activeNote.id)
    await refreshIdentity()
    window.setInterval(syncNow, 60_000)
    saveStatus.textContent = `Saved in OPFS · SQLite ${database.version}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    saveStatus.textContent = `Startup failed: ${message}`
    app.classList.add('failed')
  }
}

async function openNote(id: string) {
  if (dirty) {
    await save()
  }

  const note = database.get(id)
  if (!note) {
    throw new Error(`Note ${id} was not found`)
  }

  activeNote = note
  titleInput.value = note.title
  formatInput.value = note.format
  await mountEditor(note)
  renderNotes()
}

async function mountEditor(note: Note) {
  await editor?.destroy()
  editor = undefined
  editorRoot.replaceChildren()
  editorRoot.hidden = note.format === 'org'
  orgEditor.hidden = note.format !== 'org'

  if (note.format === 'org') {
    orgEditor.value = note.content
    return
  }

  editor = new Crepe({
    root: editorRoot,
    defaultValue: note.content,
    features: {
      [Crepe.Feature.AI]: false,
    },
  })
  editor.on((listener) => {
    listener.markdownUpdated((_context, markdown) => {
      if (markdown === note.content) return
      activeNote.content = markdown
      scheduleSave()
    })
  })
  await editor.create()
}

function renderNotes() {
  list.replaceChildren(
    ...database.list().map((note) => {
      const button = document.createElement('button')
      button.className = `note-item${note.id === activeNote.id ? ' active' : ''}`
      button.dataset.noteId = note.id
      button.innerHTML = `
        <strong>${escapeHtml(note.title || 'Untitled note')}</strong>
        <span>${note.format === 'org' ? 'ORG' : 'MD'} · ${formatDate(note.updatedAt)}</span>
      `
      button.addEventListener('click', () => void openNote(note.id))
      return button
    }),
  )
}

function scheduleSave() {
  dirty = true
  saveStatus.textContent = 'Unsaved changes'
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void save(), 500)
}

async function save() {
  if (saving || !dirty) return
  saving = true
  syncButton.disabled = true
  saveStatus.textContent = 'Saving…'

  try {
    database.update(activeNote)
    await persist()
    dirty = false
    saveStatus.textContent = 'Saved in OPFS'
    renderNotes()
  } catch (error) {
    saveStatus.textContent = `Save failed: ${messageOf(error)}`
    throw error
  } finally {
    saving = false
    syncButton.disabled = false
  }
}

async function persist() {
  await writeLocalSnapshot(database.export())
}

async function syncNow() {
  if (saving) return
  if (dirty) await save()
  syncStatus.textContent = 'Syncing…'

  try {
    const session = await sync.session()
    if (!session) {
      syncStatus.textContent = 'Sign in to sync'
      signIn()
      return
    }

    const remote = await sync.download(remoteEtag)
    if (remote.status === 'not-modified') {
      remoteEtag = remoteEtag ?? remote.etag
    } else if (remote.status === 'missing') {
      remoteEtag = undefined
    } else if (remote.etag !== remoteEtag) {
      if (await confirmRemoteReplacement(remote.updatedAt)) {
        await saveRemoteConflictSnapshot()
        const replacement = await NotesDatabase.open(remote.data)
        database.close()
        database = replacement
        remoteEtag = remote.etag
        activeNote = database.list()[0] ?? database.create('New note')
        await persist()
        renderNotes()
        await openNote(activeNote.id)
      } else {
        syncStatus.textContent = 'Sync cancelled; local copy retained'
        return
      }
    }

    const uploaded = await sync.upload(database.export(), remoteEtag)
    remoteEtag = uploaded.etag
    syncStatus.textContent = `Synced ${formatTime(new Date())}`
  } catch (error) {
    syncStatus.textContent = `Sync failed: ${messageOf(error)}`
  }
}

async function refreshIdentity() {
  try {
    const session = await sync.session()
    identity.textContent = session?.email ?? 'Local only'
    signInButton.textContent = session ? 'Sign out' : 'Sign in with Google'
  } catch {
    identity.textContent = 'Sync unavailable'
  }
}

function signIn() {
  window.open(sync.loginUrl, 'google-sign-in', 'popup,width=520,height=720')
}

async function saveRemoteConflictSnapshot() {
  const exported = database.export()
  const filename = `notes-conflict-${new Date().toISOString().replaceAll(':', '-')}.sqlite3`
  await writeLocalSnapshot(exported, filename)
}

newButton.addEventListener('click', async () => {
  if (dirty) await save()
  activeNote = database.create('New note')
  await persist()
  renderNotes()
  await openNote(activeNote.id)
  titleInput.focus()
  titleInput.select()
})

deleteButton.addEventListener('click', async () => {
  if (!window.confirm(`Delete “${activeNote.title || 'Untitled note'}”?`)) return
  database.remove(activeNote.id)
  const notes = database.list()
  activeNote = notes[0] ?? database.create('New note')
  dirty = false
  await persist()
  renderNotes()
  await openNote(activeNote.id)
})

titleInput.addEventListener('input', () => {
  activeNote.title = titleInput.value
  scheduleSave()
})

formatInput.addEventListener('change', async () => {
  if (dirty) await save()
  activeNote.format = formatInput.value as NoteFormat
  database.update(activeNote)
  dirty = true
  await save()
  await mountEditor(activeNote)
})

orgEditor.addEventListener('input', () => {
  activeNote.content = orgEditor.value
  scheduleSave()
})

syncButton.addEventListener('click', () => void syncNow())
signInButton.addEventListener('click', async () => {
  const session = await sync.session()
  if (session) {
    await sync.logout()
    await refreshIdentity()
  } else {
    signIn()
  }
})

window.addEventListener('beforeunload', (event) => {
  if (!dirty) return
  event.preventDefault()
})

window.addEventListener('focus', () => void refreshIdentity())

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing element: ${selector}`)
  return element
}

function requiredInput(selector: string) {
  return requiredElement<HTMLInputElement>(selector)
}

function requiredSelect(selector: string) {
  return requiredElement<HTMLSelectElement>(selector)
}

function requiredButton(selector: string) {
  return requiredElement<HTMLButtonElement>(selector)
}

function confirmRemoteReplacement(updatedAt?: string) {
  const timestamp = updatedAt ? ` from ${formatTime(new Date(updatedAt))}` : ''
  return Promise.resolve(
    window.confirm(
      `A newer remote database${timestamp} is available. Load it and keep this device’s current database as a conflict backup?`,
    ),
  )
}

function escapeHtml(value: string) {
  const span = document.createElement('span')
  span.textContent = value
  return span.innerHTML
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(
    new Date(value),
  )
}

function formatTime(value: Date) {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(value)
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

const welcomeText = `# Welcome to Notes

Your notes live in a real SQLite database stored in the browser's origin-private file system (OPFS).

- Write Markdown with the rich-text editor.
- Switch a note to Org mode for Org-style source editing.
- Sign in with your allowlisted Google account to synchronize the database with Cloudflare R2.

Changes are saved locally every half second. Remote synchronization is deliberately explicit when a newer snapshot is found, so a whole-database overwrite cannot silently discard work.
`

void start()
