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
import { SyncClient, type RemoteRevision } from './sync'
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

const readOnly = new Compartment()
let editor: EditorView | undefined
let database: NotesDatabase
let activeNote: Note
let saveTimer: number | undefined
let previewTimer: number | undefined
let uploadTimer: number | undefined
let cloudUploading = false
let cloudOperation: Promise<void> = Promise.resolve()
let headEtag: string | undefined
let cloudBootstrap: Uint8Array | undefined
let cloudRevisions: RemoteRevision[] = []
let cloudGeneration: string | undefined
let pendingRevision: RemoteRevision | undefined
let pendingRevisionCounter: number | undefined
let cloudBaseExists = false
let cloudIndexDatabase: NotesDatabase | undefined
let revisionNotes: Set<string>[] = []
let historicalDatabase: NotesDatabase | undefined
let viewedRevision: number | undefined
let historyRequest = 0
let optionsRequest = 0
let previewRequest = 0
let editorRequest = 0
let outputOnly = false
let cloudMode: 'local' | 'read-only' | 'read-write' = 'local'
let saving = false
let savePromise: Promise<void> | undefined
const revisions = new Revisions()
const clientId = getClientId()

async function start() {
  try {
    const snapshot = await readLocalSnapshot()
    database = await NotesDatabase.open(snapshot)
    const notes = database.list()
    activeNote = notes[0] ?? database.create('Getting started', welcomeText)
    await persist()
    renderNotes()
    await openNote(activeNote.id)
    await refreshIdentity()
    window.setInterval(renewLease, 60_000)
    saveStatus.textContent = `Saved in OPFS · SQLite ${database.version}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    saveStatus.textContent = `Startup failed: ${message}`
    app.classList.add('failed')
  }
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

  closeHistoricalView()
  activeNote = note
  setEditorMode()
  revisionSelect.value = 'current'
  titleInput.value = note.title
  await mountEditor(note, false)
  renderNotes()
  await renderRevisionOptions()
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

async function saveOperation(): Promise<void> {
  if (!revisions.localDirty) {
    scheduleCloudUpload()
    return
  }
  saving = true
  syncButton.disabled = true
  saveStatus.textContent = 'Saving…'
  const revision = revisions.current

  try {
    database.update(activeNote)
    await persist()
    revisions.savedLocal(revision)
    saveStatus.textContent = 'Saved in OPFS'
    renderNotes()
  } catch (error) {
    saveStatus.textContent = `Save failed: ${messageOf(error)}`
    throw error
  } finally {
    saving = false
    syncButton.disabled = false
  }
  if (revisions.localDirty) {
    await saveOperation()
  } else {
    scheduleCloudUpload()
  }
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

function scheduleCloudUpload() {
  if (
    cloudMode !== 'read-write' ||
    !revisions.cloudDirty ||
    revisions.localDirty ||
    saving
  ) return
  window.clearTimeout(uploadTimer)
  uploadTimer = window.setTimeout(() => void uploadCloud(), 2_000)
}

async function uploadCloud() {
  return serializeCloud(uploadCloudOperation)
}

function serializeCloud(operation: () => Promise<void>) {
  const result = cloudOperation.then(operation, operation)
  cloudOperation = result.catch(() => {})
  return result
}

async function uploadCloudOperation() {
  if (
    cloudMode !== 'read-write' ||
    !revisions.cloudDirty ||
    revisions.localDirty ||
    saving ||
    cloudUploading
  ) return
  cloudUploading = true
  syncStatus.textContent = 'Uploading…'
  let revision = revisions.local
  let uploadCompleted = false
  try {
    const uploadingPatchset = cloudBaseExists
    if (uploadingPatchset) {
      if (!cloudIndexDatabase) await rebuildHistoryIndex()
      if (!pendingRevision) {
        pendingRevision = {
          number: cloudRevisions.length + 1,
          createdAt: new Date().toISOString(),
          patchset: database.patchset(),
        }
        pendingRevisionCounter = revision
        database.startPatchset()
      }
      revision = pendingRevisionCounter!
      cloudGeneration ??= crypto.randomUUID()
      if (!headEtag) {
        for (const legacyRevision of cloudRevisions) {
          await sync.uploadRevision(
            cloudGeneration,
            legacyRevision,
            clientId,
          )
        }
      }
      await sync.uploadRevision(cloudGeneration, pendingRevision, clientId)
      const result = await sync.uploadHead(
        {
          generation: cloudGeneration,
          revision: pendingRevision.number,
          revisionKeys: [
            ...cloudRevisions.map((revision) => revision.attemptKey ?? null),
            pendingRevision.attemptKey!,
          ],
        },
        headEtag,
        clientId,
      )
      headEtag = result.etag
      const published = pendingRevision
      cloudRevisions = [...cloudRevisions, published]
      pendingRevision = undefined
      pendingRevisionCounter = undefined
      revisions.savedCloud(revision)
      try {
        cloudIndexDatabase!.applyPatchset(published.patchset)
        revisionNotes.push(noteIds(cloudIndexDatabase!))
      } catch {
        cloudIndexDatabase?.close()
        cloudIndexDatabase = undefined
        revisionNotes = []
        await rebuildHistoryIndex()
      }
    } else {
      database.startPatchset()
      const snapshot = database.export()
      database.startPatchset()
      const indexDatabase = await NotesDatabase.open(snapshot)
      try {
        await sync.upload(snapshot, undefined, clientId)
      } catch (error) {
        indexDatabase.close()
        throw error
      }
      cloudBaseExists = true
      cloudBootstrap = snapshot
      cloudIndexDatabase?.close()
      cloudIndexDatabase = indexDatabase
      revisionNotes = [noteIds(cloudIndexDatabase)]
      cloudRevisions = []
      cloudGeneration = undefined
      headEtag = undefined
      pendingRevision = undefined
      pendingRevisionCounter = undefined
    }
    revisions.savedCloud(revision)
    syncStatus.textContent = `Cloud saved ${formatTime(new Date())}`
    await renderRevisionOptions()
    uploadCompleted = true
  } catch (error) {
    syncStatus.textContent = `Upload failed: ${messageOf(error)}`
  } finally {
    cloudUploading = false
  }
  if (uploadCompleted && revisions.cloudDirty) {
    scheduleCloudUpload()
  }
}

async function syncNow() {
  return serializeCloud(syncNowOperation)
}

async function syncNowOperation() {
  if (saving) return
  if (revisions.localDirty) await save()
  syncStatus.textContent = 'Opening cloud copy…'

  try {
    const session = await sync.session()
    if (!session) {
      syncStatus.textContent = 'Sign in to sync'
      signIn()
      return
    }

    const lease = await sync.acquire(clientId)
    cloudMode = lease.acquired ? 'read-write' : 'read-only'
    setEditorMode()

    const remote = await sync.download()
    let cloudMatchedLocal = false
    let remoteNeedsUpload = false
    if (remote.status === 'ok') {
      const remoteDatabase = await NotesDatabase.open(remote.data)
      const remoteRevisionNotes = [noteIds(remoteDatabase)]
      for (const revision of remote.revisions) {
        remoteDatabase.applyPatchset(revision.patchset)
        remoteRevisionNotes.push(noteIds(remoteDatabase))
      }
      const remoteIndexSnapshot = remoteDatabase.export()
      const local = database.export()
      const comparedRevision = revisions.local
      const comparedCurrent = revisions.current
      cloudMatchedLocal = database.hasSameNotes(remoteDatabase)
      if (!cloudMatchedLocal) {
        if (
          !window.confirm(
            `Open the cloud copy from ${formatTime(new Date(remote.updatedAt ?? Date.now()))}? The current local database will replace the single OPFS recovery copy.`,
          )
        ) {
          await sync.release(clientId)
          cloudMode = 'local'
          remoteDatabase.close()
          setEditorMode()
          syncStatus.textContent = 'Cloud open cancelled'
          return
        }
        await saveRemoteConflictSnapshot(local)
        if (revisions.current !== comparedCurrent) {
          remoteDatabase.close()
          cloudMode = 'local'
          setEditorMode()
          await sync.release(clientId)
          syncStatus.textContent = 'Local edits changed while opening the cloud copy; retry sync'
          return
        }
        database.close()
        database = remoteDatabase
        database.startPatchset()
        const nextNote = database.list()[0]
        if (nextNote) {
          activeNote = nextNote
        } else {
          activeNote = database.create('New note')
          searchInput.value = ''
          revisions.changed()
          remoteNeedsUpload = true
        }
        const persistedRevision = revisions.current
        await persist()
        revisions.savedLocal(persistedRevision)
        renderNotes()
        await openNote(activeNote.id)
      } else {
        database.startPatchset()
      }
      const indexDatabase = cloudMatchedLocal
        ? remoteDatabase
        : await NotesDatabase.open(remoteIndexSnapshot)
      cloudIndexDatabase?.close()
      cloudIndexDatabase = indexDatabase
      revisionNotes = remoteRevisionNotes
      cloudBaseExists = true
      cloudBootstrap = remote.data
      cloudRevisions = remote.revisions
      cloudGeneration = remote.head?.generation
      headEtag = remote.headEtag
      pendingRevision = undefined
      pendingRevisionCounter = undefined
      if (!remoteNeedsUpload) revisions.savedCloud(comparedRevision)
      await renderRevisionOptions()
      if (remoteNeedsUpload) {
        scheduleCloudUpload()
      }
    } else if (remote.status === 'missing' && lease.acquired) {
      headEtag = undefined
      cloudBootstrap = undefined
      cloudRevisions = []
      cloudGeneration = undefined
      cloudBaseExists = false
      pendingRevision = undefined
      pendingRevisionCounter = undefined
      cloudIndexDatabase?.close()
      cloudIndexDatabase = undefined
      revisionNotes = []
      revisions.cloudMissing()
      await uploadCloudOperation()
    }

    syncStatus.textContent = lease.acquired
      ? `${cloudMatchedLocal ? 'Cloud copy matches local; ' : ''}Read/write until ${formatTime(new Date(lease.expiresAt))}`
      : `Read-only; another device holds the write lease until ${formatTime(new Date(lease.expiresAt))}`
  } catch (error) {
    syncStatus.textContent = `Sync failed: ${messageOf(error)}`
  }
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

async function renderRevisionOptions() {
  const request = ++optionsRequest
  const noteId = activeNote.id
  const options = [new Option('Current', 'current')]
  if (cloudBootstrap && revisionNotes[0]?.has(noteId)) {
    options.push(new Option('Revision #0', '0'))
  }
  for (const revision of cloudRevisions) {
    if (!revisionNotes[revision.number]?.has(noteId)) continue
    options.push(new Option(
      `Revision #${revision.number} · ${formatDate(revision.createdAt)}`,
      revision.number.toString(),
    ))
  }
  if (request !== optionsRequest || activeNote.id !== noteId) return
  revisionSelect.replaceChildren(...options)
  revisionSelect.disabled = options.length === 1
  revisionSelect.value = viewedRevision?.toString() ?? 'current'
}

async function viewRevision(number: number) {
  if (!cloudBootstrap) return
  const request = ++historyRequest
  const noteId = activeNote.id
  const bootstrap = cloudBootstrap
  const remoteRevisions = cloudRevisions
  if (revisions.localDirty) await save()
  if (request !== historyRequest || activeNote.id !== noteId) return

  const historical = await NotesDatabase.open(bootstrap)
  try {
    if (request !== historyRequest || activeNote.id !== noteId) {
      historical.close()
      return
    }
    for (const revision of remoteRevisions) {
      if (revision.number > number) break
      historical.applyPatchset(revision.patchset)
    }
    const note = historical.get(noteId)
    if (!note) {
      historical.close()
      syncStatus.textContent = `This note did not exist at revision #${number}`
      revisionSelect.value = 'current'
      return
    }

    closeHistoricalView()
    historicalDatabase = historical
    viewedRevision = number
    titleInput.value = note.title
    await mountEditor(note, true)
    setEditorMode()
  } catch (error) {
    historical.close()
    throw error
  }
}

function closeHistoricalView() {
  historicalDatabase?.close()
  historicalDatabase = undefined
  viewedRevision = undefined
}

function noteIds(source: NotesDatabase) {
  return new Set(source.list().map((note) => note.id))
}

async function rebuildHistoryIndex() {
  if (!cloudBootstrap) throw new Error('Cloud bootstrap is unavailable')
  const index = await NotesDatabase.open(cloudBootstrap)
  try {
    const notes = [noteIds(index)]
    for (const revision of cloudRevisions) {
      index.applyPatchset(revision.patchset)
      notes.push(noteIds(index))
    }
    cloudIndexDatabase?.close()
    cloudIndexDatabase = index
    revisionNotes = notes
  } catch (error) {
    index.close()
    throw error
  }
}

async function renewLease() {
  if (cloudMode !== 'read-write') return
  try {
    const lease = await sync.renew(clientId)
    if (lease.acquired && cloudMode !== 'read-write') {
      cloudMode = 'read-write'
      setEditorMode()
    }
    syncStatus.textContent = lease.acquired
      ? `Read/write until ${formatTime(new Date(lease.expiresAt))}`
      : `Read-only; write lease renewed by another device`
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

async function saveRemoteConflictSnapshot(data: Uint8Array) {
  await writeLocalSnapshot(data, 'notes-before-cloud.sqlite3')
}

newButton.addEventListener('click', async () => {
  if (revisions.localDirty) await save()
  activeNote = database.create('New note')
  revisions.changed()
  await save()
  renderNotes()
  await openNote(activeNote.id)
  titleInput.focus()
  titleInput.select()
})

revisionSelect.addEventListener('change', async () => {
  const number = Number(revisionSelect.value)
  if (!Number.isInteger(number)) {
    historyRequest++
    closeHistoricalView()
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
  const notes = database.list()
  activeNote = notes[0] ?? database.create('New note')
  revisions.changed()
  await save()
  renderNotes()
  await openNote(activeNote.id)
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
    if (revisions.cloudDirty) {
      await uploadCloud()
      if (revisions.cloudDirty) {
        syncStatus.textContent = 'Resolve the cloud upload before signing out'
        return
      }
    }
    if (cloudMode !== 'local') await sync.release(clientId)
    cloudMode = 'local'
    setEditorMode()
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
