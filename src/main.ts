import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Compartment, EditorState } from '@codemirror/state'
import { drawSelection, EditorView, keymap } from '@codemirror/view'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { NotesDatabase, type Note } from './database'
import { readLocalSnapshot, writeLocalSnapshot } from './opfs'
import { Revisions } from './revisions'
import {
  SyncClient,
  type RemoteHead,
  type RemoteRevision,
  type RemoteSnapshot,
} from './sync'
import './style.css'

const apiUrl =
  import.meta.env.VITE_SYNC_API_URL || 'https://burgy-notes.jburgy.workers.dev'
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
        <button id="sync-now" class="icon-button" title="Open cloud copy" aria-label="Open cloud copy">
          <span aria-hidden="true">↻</span>
        </button>
      </div>
      <input id="search" type="search" aria-label="Search notes" placeholder="Search notes">
      <nav id="note-list" aria-label="Notes"></nav>
      <div class="sidebar-footer">
        <button id="sign-in">Sign in with Google</button>
        <span id="identity">Local only</span>
      </div>
    </aside>
    <main>
      <header class="toolbar">
        <input id="title" aria-label="Note title" placeholder="Untitled note" autocomplete="off">
        <select id="revision-select" aria-label="View note revision">
          <option value="current">Current</option>
        </select>
        <span id="write-mode" class="mode-badge">Local</span>
        <button id="toggle-editor" class="secondary-button" aria-pressed="false">
          Output only
        </button>
        <button id="delete-note" class="danger-link">Delete</button>
      </header>
      <div class="document">
        <section id="preview" class="preview" aria-label="Rendered Markdown"></section>
        <section id="editor" class="source" aria-label="Markdown source"></section>
      </div>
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
const searchInput = requiredInput('#search')
const list = requiredElement<HTMLElement>('#note-list')
const editorRoot = requiredElement<HTMLElement>('#editor')
const preview = requiredElement<HTMLElement>('#preview')
const saveStatus = requiredElement<HTMLElement>('#save-status')
const syncStatus = requiredElement<HTMLElement>('#sync-status')
const identity = requiredElement<HTMLElement>('#identity')
const writeMode = requiredElement<HTMLElement>('#write-mode')
const revisionSelect = requiredElement<HTMLSelectElement>('#revision-select')
const toggleEditorButton = requiredButton('#toggle-editor')
const documentView = requiredElement<HTMLElement>('.document')

interface PendingRevision {
  head: RemoteHead
  revision: RemoteRevision
  noteIds: Set<string>
  localRevision: number
}

const readOnly = new Compartment()
let editor: EditorView | undefined
let database: NotesDatabase
let activeNote: Note
let saveTimer: number | undefined
let previewTimer: number | undefined
let uploadTimer: number | undefined
let cloudQueue: Promise<void> = Promise.resolve()
let cloud: RemoteSnapshot | undefined
// Notes present at each cloud revision; entry zero is the bootstrap database.
let revisionNoteIds: Set<string>[] = []
// Kept across failed uploads so that a retry reuses the same object key.
let pending: PendingRevision | undefined
let viewedRevision: number | undefined
let historyRequest = 0
let previewRequest = 0
let editorRequest = 0
let outputOnly = false
let cloudMode: 'local' | 'read-only' | 'read-write' = 'local'
let savePromise: Promise<void> | undefined
const revisions = new Revisions()
const clientId = getClientId()

async function start() {
  try {
    app.inert = true
    saveStatus.textContent = 'Notes is open in another tab; close it to continue here'
    await lockEditing()
    saveStatus.textContent = 'Opening SQLite…'

    const snapshot = await readLocalSnapshot()
    // A new database contains no cloud version; claiming one would delete its notes.
    if (!snapshot?.byteLength) rememberTips()
    database = await NotesDatabase.open(snapshot)
    const notes = database.list()
    activeNote = notes[0] ?? database.create('Getting started', welcomeText)
    await persist()
    renderNotes()
    await openNote(activeNote.id)
    app.inert = false
    await refreshIdentity()
    window.setInterval(renewLease, 60_000)
    saveStatus.textContent = `Saved in OPFS · SQLite ${database.version}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    saveStatus.textContent = `Startup failed: ${message}`
    app.classList.add('failed')
  }
}

/** Tabs share one OPFS file, so only the tab holding this lock may run. */
function lockEditing() {
  return new Promise<void>((resolve, reject) => {
    navigator.locks
      .request('notes-editor', () => {
        resolve()
        return new Promise(() => {})
      })
      .catch(reject)
  })
}

async function openNote(id: string) {
  const request = ++historyRequest
  if (revisions.localDirty) {
    await save()
  }
  if (request !== historyRequest) return

  const note = database.get(id)
  if (!note) {
    throw new Error(`Note ${id} was not found`)
  }

  viewedRevision = undefined
  activeNote = note
  setEditorMode()
  revisionSelect.value = 'current'
  titleInput.value = note.title
  await mountEditor(note, false)
  renderNotes()
  renderRevisionOptions()
}

async function mountEditor(note: Note, readOnlyView: boolean) {
  const request = ++editorRequest
  window.clearTimeout(previewTimer)
  editor?.destroy()
  editor = undefined
  editorRoot.replaceChildren()
  await renderMarkdown(note.content)
  if (request !== editorRequest) return

  editor = new EditorView({
    parent: editorRoot,
    state: EditorState.create({
      doc: note.content,
      extensions: [
        markdown(),
        history(),
        drawSelection(),
        EditorView.lineWrapping,
        syntaxHighlighting(defaultHighlightStyle),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        readOnly.of(EditorState.readOnly.of(readOnlyView || cloudMode === 'read-only')),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || readOnlyView) return
          activeNote.content = update.state.doc.toString()
          scheduleSave()
          schedulePreview(activeNote.content)
        }),
      ],
    }),
  })
}

function renderNotes() {
  const notes = database.search(searchInput.value)
  list.replaceChildren(
    ...notes.map((note) => {
      const button = document.createElement('button')
      button.className = `note-item${note.id === activeNote.id ? ' active' : ''}`
      button.dataset.noteId = note.id
      button.innerHTML = `
        <strong>${escapeHtml(note.title || 'Untitled note')}</strong>
        <span>MD · ${formatDate(note.updatedAt)}</span>
      `
      button.addEventListener('click', () => void openNote(note.id))
      return button
    }),
  )
}

function scheduleSave() {
  revisions.changed()
  saveStatus.textContent = 'Unsaved changes'
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void save(), 500)
}

function save() {
  if (!savePromise) {
    savePromise = saveOperation().finally(() => {
      savePromise = undefined
    })
  }
  return savePromise
}

async function saveOperation() {
  syncButton.disabled = true
  try {
    while (revisions.localDirty) {
      saveStatus.textContent = 'Saving…'
      const revision = revisions.current
      database.update(activeNote)
      await persist()
      revisions.savedLocal(revision)
      saveStatus.textContent = 'Saved in OPFS'
      renderNotes()
    }
  } catch (error) {
    saveStatus.textContent = `Save failed: ${messageOf(error)}`
    throw error
  } finally {
    syncButton.disabled = false
  }
  scheduleCloudUpload()
}

async function persist() {
  await writeLocalSnapshot(database.export())
}

function schedulePreview(markdownText: string) {
  window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => void renderMarkdown(markdownText), 350)
}

async function renderMarkdown(markdownText: string) {
  const request = ++previewRequest
  const rendered = await marked.parse(markdownText, { async: true })
  if (request !== previewRequest) return
  preview.innerHTML = DOMPurify.sanitize(rendered)
}

function canUpload() {
  return cloudMode === 'read-write' && revisions.cloudDirty && !revisions.localDirty
}

function scheduleCloudUpload() {
  if (!canUpload()) return
  window.clearTimeout(uploadTimer)
  uploadTimer = window.setTimeout(() => void uploadCloud(), 2_000)
}

function serializeCloud(operation: () => Promise<void>) {
  cloudQueue = cloudQueue.then(operation, operation)
  return cloudQueue
}

function uploadCloud() {
  return serializeCloud(uploadCloudOperation)
}

async function uploadCloudOperation() {
  if (!canUpload()) return
  syncStatus.textContent = 'Uploading…'
  try {
    if (cloud) {
      await uploadPatchset(cloud)
    } else {
      const localRevision = revisions.local
      const noteIds = database.noteIds()
      const data = database.export()
      database.startPatchset()
      const tip = await sync.uploadBootstrap(data, clientId)
      cloud = { tip, data, revisions: [] }
      rememberTips(tip)
      revisionNoteIds = [noteIds]
      revisions.savedCloud(localRevision)
    }
    syncStatus.textContent = `Cloud saved ${formatTime(new Date())}`
    renderRevisionOptions()
    scheduleCloudUpload()
  } catch (error) {
    syncStatus.textContent = `Upload failed: ${messageOf(error)}`
  }
}

function newPending(base: RemoteSnapshot, patchset: Uint8Array): PendingRevision {
  return {
    head: {
      generation: base.head?.generation ?? crypto.randomUUID(),
      revisionKeys: [...(base.head?.revisionKeys ?? []), crypto.randomUUID()],
    },
    revision: { createdAt: new Date().toISOString(), patchset },
    noteIds: database.noteIds(),
    localRevision: revisions.local,
  }
}

async function uploadPatchset(base: RemoteSnapshot) {
  if (!pending) {
    pending = newPending(base, database.patchset())
    database.startPatchset()
  }
  const { head, revision, noteIds, localRevision } = pending
  const tip = head.revisionKeys.at(-1)!
  await sync.uploadRevision(head, revision, clientId)
  // The head may be published even if its response is lost.
  rememberTips(base.tip, tip)
  const headEtag = await sync.uploadHead(head, base.headEtag, clientId)
  rememberTips(tip)
  cloud = { ...base, tip, head, headEtag, revisions: [...base.revisions, revision] }
  revisionNoteIds.push(noteIds)
  pending = undefined
  revisions.savedCloud(localRevision)
}

function syncNow() {
  return serializeCloud(syncNowOperation)
}

async function syncNowOperation() {
  try {
    syncStatus.textContent = 'Opening cloud copy…'
    if (!(await sync.session())) {
      syncStatus.textContent = 'Sign in to sync'
      signIn()
      return
    }

    const lease = await sync.acquire(clientId)
    cloudMode = lease.acquired ? 'read-write' : 'read-only'
    setEditorMode()

    const remote = await sync.download()
    let detail = ''
    if (remote) {
      const outcome = await openRemote(remote)
      if (outcome === 'aborted') return
      if (outcome === 'matched') detail = 'Cloud copy matches local; '
      if (outcome === 'ahead') detail = 'Newer local edits kept; '
    } else if (lease.acquired) {
      if (revisions.localDirty) await save()
      cloud = undefined
      revisionNoteIds = []
      pending = undefined
      revisions.cloudMissing()
      await uploadCloudOperation()
      // Keep the upload's own status, which may be an error.
      if (revisions.cloudDirty) return
    }

    const expiry = formatTime(new Date(lease.expiresAt))
    syncStatus.textContent = lease.acquired
      ? `${detail}Read/write until ${expiry}`
      : `${detail}Read-only; another device holds the write lease until ${expiry}`
  } catch (error) {
    syncStatus.textContent = `Sync failed: ${messageOf(error)}`
  }
}

async function openRemote(
  remote: RemoteSnapshot,
): Promise<'matched' | 'ahead' | 'replaced' | 'aborted'> {
  const remoteDatabase = await NotesDatabase.open(remote.data)
  const noteIds = [remoteDatabase.noteIds()]
  for (const revision of remote.revisions) {
    remoteDatabase.applyPatchset(revision.patchset)
    noteIds.push(remoteDatabase.noteIds())
  }

  // Edits typed during the download must reach the comparison and recovery copy.
  if (revisions.localDirty) await save()

  const adoptCloud = () => {
    database.startPatchset()
    cloud = remote
    revisionNoteIds = noteIds
    pending = undefined
  }

  if (database.hasSameNotes(remoteDatabase)) {
    remoteDatabase.close()
    adoptCloud()
    rememberTips(remote.tip)
    revisions.savedCloud(revisions.current)
    renderRevisionOptions()
    return 'matched'
  }

  if (knownTips().includes(remote.tip)) {
    const patchset = database.patchsetFrom(remoteDatabase)
    remoteDatabase.close()
    adoptCloud()
    rememberTips(remote.tip)
    pending = newPending(remote, patchset)
    revisions.cloudMissing()
    renderRevisionOptions()
    scheduleCloudUpload()
    return 'ahead'
  }

  if (
    !window.confirm(
      `Open the cloud copy from ${formatTime(new Date(remote.updatedAt ?? Date.now()))}? The current local database will replace the single OPFS recovery copy.`,
    )
  ) {
    remoteDatabase.close()
    await releaseLease()
    syncStatus.textContent = 'Cloud open cancelled'
    return 'aborted'
  }

  // Block input so that no edit can land in the database being replaced.
  app.inert = true
  try {
    await writeLocalSnapshot(database.export(), 'notes-before-cloud.sqlite3')
    database.close()
    database = remoteDatabase
    adoptCloud()
    revisions.savedCloud(revisions.current)

    const nextNote = database.list()[0]
    if (nextNote) {
      activeNote = nextNote
    } else {
      activeNote = database.create('New note')
      searchInput.value = ''
      revisions.changed()
    }
    await persist()
    revisions.savedLocal(revisions.current)
    rememberTips(remote.tip)
    await openNote(activeNote.id)
  } finally {
    app.inert = false
  }
  scheduleCloudUpload()
  return 'replaced'
}

async function releaseLease() {
  cloudMode = 'local'
  setEditorMode()
  await sync.release(clientId)
}

/** Cloud versions whose content the local database already includes. */
function knownTips(): string[] {
  return JSON.parse(localStorage.getItem('notes-cloud-tips') ?? '[]')
}

function rememberTips(...tips: string[]) {
  localStorage.setItem('notes-cloud-tips', JSON.stringify(tips))
}

async function refreshIdentity() {
  try {
    const session = await sync.session()
    identity.textContent = session?.email ?? 'Local only'
    signInButton.textContent = session ? 'Sign out' : 'Sign in with Google'
    if (session && cloudMode === 'local') {
      syncStatus.textContent = 'Signed in · Not synced'
    } else if (!session && cloudMode === 'local') {
      syncStatus.textContent = 'Not signed in'
    }
  } catch {
    identity.textContent = 'Sync unavailable'
    if (cloudMode === 'local') syncStatus.textContent = 'Sync unavailable'
  }
}

function renderRevisionOptions() {
  const options = [new Option('Current', 'current')]
  revisionNoteIds.forEach((noteIds, number) => {
    if (!noteIds.has(activeNote.id)) return
    const revision = cloud?.revisions[number - 1]
    const date = revision ? ` · ${formatDate(revision.createdAt)}` : ''
    options.push(new Option(`Revision #${number}${date}`, number.toString()))
  })
  revisionSelect.replaceChildren(...options)
  revisionSelect.disabled = options.length === 1
  revisionSelect.value = viewedRevision?.toString() ?? 'current'
}

async function viewRevision(number: number) {
  if (!cloud) return
  const request = ++historyRequest
  const noteId = activeNote.id
  const { data, revisions: patches } = cloud
  if (revisions.localDirty) await save()
  if (request !== historyRequest || activeNote.id !== noteId) return

  const historical = await NotesDatabase.open(data)
  let note: Note | undefined
  try {
    for (const { patchset } of patches.slice(0, number)) {
      historical.applyPatchset(patchset)
    }
    note = historical.get(noteId)
  } finally {
    historical.close()
  }
  if (request !== historyRequest || activeNote.id !== noteId) return
  if (!note) throw new Error(`Note ${noteId} is missing from revision #${number}`)

  viewedRevision = number
  titleInput.value = note.title
  await mountEditor(note, true)
  setEditorMode()
}

async function renewLease() {
  if (cloudMode !== 'read-write') return
  try {
    const lease = await sync.renew(clientId)
    syncStatus.textContent = `Read/write until ${formatTime(new Date(lease.expiresAt))}`
    if (revisions.cloudDirty) await uploadCloud()
  } catch (error) {
    cloudMode = 'read-only'
    setEditorMode()
    syncStatus.textContent = `Lease lost: ${messageOf(error)}`
  }
}

function setEditorMode() {
  const historical = viewedRevision !== undefined
  editor?.dispatch({
    effects: readOnly.reconfigure(
      EditorState.readOnly.of(historical || cloudMode === 'read-only'),
    ),
  })
  writeMode.textContent = historical
    ? `Revision #${viewedRevision}`
    : cloudMode === 'local'
      ? 'Local'
      : cloudMode === 'read-write'
        ? 'Read/write'
        : 'Read only'
  writeMode.dataset.mode = historical ? 'history' : cloudMode
  titleInput.readOnly = historical || cloudMode === 'read-only'
  newButton.disabled = historical || cloudMode === 'read-only'
  deleteButton.disabled = historical || cloudMode === 'read-only'
}

function toggleOutputOnly() {
  outputOnly = !outputOnly
  documentView.classList.toggle('output-only', outputOnly)
  toggleEditorButton.setAttribute('aria-pressed', outputOnly.toString())
  toggleEditorButton.textContent = outputOnly ? 'Split view' : 'Output only'
}

function signIn() {
  const popup = window.open(sync.loginUrl, 'google-sign-in', 'popup,width=520,height=720')
  if (!popup) return
  const checkClosed = window.setInterval(() => {
    if (!popup.closed) return
    window.clearInterval(checkClosed)
    void refreshIdentity()
  }, 250)
}

newButton.addEventListener('click', async () => {
  if (revisions.localDirty) await save()
  // Open before saving, so that typing during the save reaches the new note.
  await openNote(database.create('New note').id)
  revisions.changed()
  await save()
  titleInput.focus()
  titleInput.select()
})

revisionSelect.addEventListener('change', async () => {
  const number = Number(revisionSelect.value)
  if (!Number.isInteger(number)) {
    historyRequest++
    viewedRevision = undefined
    revisionSelect.value = 'current'
    titleInput.value = activeNote.title
    await mountEditor(activeNote, false)
    setEditorMode()
    return
  }
  await viewRevision(number)
})

toggleEditorButton.addEventListener('click', toggleOutputOnly)

deleteButton.addEventListener('click', async () => {
  if (!window.confirm(`Delete “${activeNote.title || 'Untitled note'}”?`)) return
  database.remove(activeNote.id)
  await openNote((database.list()[0] ?? database.create('New note')).id)
  revisions.changed()
  await save()
})

titleInput.addEventListener('input', () => {
  activeNote.title = titleInput.value
  scheduleSave()
})

searchInput.addEventListener('input', renderNotes)

syncButton.addEventListener('click', () => void syncNow())
signInButton.addEventListener('click', async () => {
  const session = await sync.session()
  if (session) {
    if (cloudMode === 'read-write' && revisions.cloudDirty) {
      await uploadCloud()
      if (revisions.cloudDirty) {
        syncStatus.textContent = 'Resolve the cloud upload before signing out'
        return
      }
    }
    if (cloudMode !== 'local') await releaseLease()
    await sync.logout()
    await refreshIdentity()
  } else {
    signIn()
  }
})

window.addEventListener('beforeunload', (event) => {
  if (!revisions.localDirty) return
  event.preventDefault()
})

window.addEventListener('focus', () => void refreshIdentity())
window.addEventListener('message', (event) => {
  if (event.origin !== new URL(apiUrl).origin) return
  if (event.data?.type === 'notes-auth-complete') void refreshIdentity()
})

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing element: ${selector}`)
  return element
}

function requiredInput(selector: string) {
  return requiredElement<HTMLInputElement>(selector)
}

function requiredButton(selector: string) {
  return requiredElement<HTMLButtonElement>(selector)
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

function getClientId() {
  const key = 'notes-client-id'
  let id = sessionStorage.getItem(key)
  if (!id) {
    id = crypto.randomUUID()
    sessionStorage.setItem(key, id)
  }
  return id
}

const welcomeText = `# Welcome to Notes

Your notes live in a real SQLite database stored in the browser's origin-private file system (OPFS).

- Write Markdown on the right and see a debounced rendered preview on the left.
- Sign in with your allowlisted Google account to synchronize the database with Cloudflare R2.

Changes are saved locally every half second. Remote synchronization is deliberately explicit when a newer snapshot is found, so a whole-database overwrite cannot silently discard work.
`

void start()
