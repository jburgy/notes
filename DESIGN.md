# Notes Design

This document is for future grug brain. It records what the app is, why it is
that way, and which clever ideas we deliberately rejected.

When a change conflicts with this document, pause before making the change.
Simple working behavior is more valuable than an impressive architecture.

## The one-sentence design

The browser edits a whole SQLite document locally and appends small SQLite
patchsets to revision history in Cloudflare R2 while one durable lease says
this device is the only writer.

## Keep these properties

- Markdown is the only note format.
- The local SQLite file is the durable application document.
- Each note is a row, and each Markdown document is ordinary `TEXT`.
- Another device cannot silently merge or overwrite an active writer.
- Secrets remain in Cloudflare Worker secrets.
- The app works locally before cloud sync is configured.
- A cloud pull compares note rows before replacing anything locally.
- Local edits made on top of the current cloud version are kept and uploaded.

## 1. One SQLite file is the document

All notes live in one portable database named `notes.sqlite3`.

The important schema is small:

```sql
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Markdown is the complete value of `content`. There is no hidden custom file
format, XML, editor state, or separate pile of files.

SQLite is the document format because:

- the file is portable;
- ordinary SQLite tools can inspect it;
- the schema explains the format;
- transactions are available if the app later needs them;
- a versioned file can outlive this application.

The schema version is stored with `PRAGMA user_version`. The current version is
3. Version 3 adds an FTS5 external-content index named `notes_fts`.

SQLite triggers keep the search index current when a note is inserted, updated,
or deleted. Search terms use prefix matching, so `cook` finds `cooking`.

### Important limitation

The browser currently deserializes the OPFS file into an in-memory SQLite
database, then serializes the complete database after a save. SQLite is
genuinely the application file format, but the browser is not using SQLite
directly as an incrementally written OPFS file.

This is deliberate. Direct SQLite OPFS VFS support adds Worker, shared-memory,
locking, and browser-header complexity. GitHub Pages cannot easily provide the
headers required by every SQLite OPFS VFS option.

## 2. OPFS is the local durable copy

OPFS contains:

- `notes.sqlite3`: the active local database.
- `notes-before-cloud.sqlite3`: at most one recovery copy from before a
  differing cloud database was opened.

The recovery copy is created only when:

1. the cloud notes differ from the local notes,
2. the cloud has moved past the version this browser last synchronized, and
3. the user confirms opening the cloud copy.

If the note rows match, nothing is replaced and no backup is created.

Do not change the recovery file into timestamped files unless a visible
retention and recovery UI is also added. Otherwise the origin slowly fills
with files that nobody can find.

### Which cloud version the local notes include

`localStorage` key `notes-cloud-tips` names the cloud versions whose content
the local database already includes. If the cloud is still at one of them, the
local notes are simply newer: sync keeps them and uploads the difference as one
patchset. Two versions are listed only while a head update is in flight, because
its response can be lost.

The list is cleared when `notes.sqlite3` is missing. Otherwise a new, empty
database would look newer than the cloud and delete every note in it.

### One tab at a time

Tabs share the same OPFS file, so two running tabs would overwrite each other.
A Web Lock lets one tab run; any other tab waits until that one closes, then
loads the saved file.

## 3. Markdown is the source of truth

The editor uses:

- CodeMirror for Markdown source editing;
- a debounced rendered preview;
- DOMPurify before rendered Markdown enters the page.

The preview waits briefly after typing so it does not flicker or steal scroll
position on every keystroke.

### Why not Milkdown or WYSIWYG?

Milkdown required ProseMirror, Vue, Remark, many editor plugins, and a much
larger dependency graph. A browser textarea plus preview was simpler, but
CodeMirror gives useful Markdown highlighting and undo without becoming the
application model.

### Why not Org mode?

Org mode added a format flag, a second editor path, alternate CSS, and
conversion ambiguity. Markdown is enough. Do not add another editor format
unless real users demand it.

## 4. CodeMirror owns undo/redo

CodeMirror's in-memory history is the undo system.

It is expected to disappear when:

- the note is closed,
- another note is opened,
- the page is reloaded.

SQLite stores the current state, not CodeMirror transactions. This keeps the
database readable and avoids storing a permanent editor-specific history
format.

Do not add persistent undo tables merely because SQLite can do it. Add them
only if undo surviving page reload becomes a real requirement.

## 5. Cloud sync moves one database, then patchsets

The first cloud upload stores the complete `notes.sqlite3` bootstrap database.
Subsequent uploads use SQLite's Session Extension to write one immutable
patchset containing only the rows changed since the previous synchronized
revision, then advance a small head manifest. Clients reconstruct the current
cloud copy by applying all retained patchsets in order after downloading the
bootstrap database.

The flow is:

1. Save the active database to OPFS.
2. Acquire or renew the write lease.
3. Download the bootstrap database and revision history, or append a patchset
   after the bootstrap database exists.
4. Use the returned R2 ETag for conditional upload.
5. Refuse a write if the ETag changed.

Patchsets omit old row values and therefore have less conflict detection than
full changesets. This is safe for the current one-writer lease model: every
patchset is applied in sequence to the immutable bootstrap database and a
changed ETag makes the client reopen before writing.

Historical notes are reconstructed on demand in a separate in-memory database
and displayed read-only. Viewing an older revision never changes the active
database or cloud head, so this requires no reverse changeset, fork, or
fast-forward operation.

### Why not stream the SQLite WAL?

This was considered and rejected.

The browser currently has no WAL because it edits an in-memory SQLite database.
To stream a WAL safely, the app would need:

- a persistent OPFS VFS in a Worker;
- WAL mode and exclusive locking;
- generation tracking for the base database;
- WAL frame extraction and ordering;
- checkpoint/reset handling;
- matching base database plus WAL recovery;
- partial-write and corruption recovery.

SQLite WASM's OPFS WAL mode requires exclusive locking and does not provide a
useful concurrency advantage in this environment. R2 can transfer byte ranges,
but moving WAL bytes is not the hard part. Correctly identifying and replaying
the matching SQLite database generation is the hard part.

For this application, WAL streaming is roughly 9/10 complexity compared with
5/10 for whole-file snapshots.

The Session Extension records logical row changes without the locking,
checkpoint, and generation-coupling work required by raw WAL streaming.

## 6. One writer uses an old-office check-out model

A SQLite-backed Durable Object stores the current write lease:

- one lease owner;
- ten-minute expiry;
- one-minute renewal while a writer remains open.

The first device receives read/write mode. Other devices can open the cloud
database read-only. A lost or expired lease disables editing.

The Durable Object also validates the lease during the R2 upload. This matters:
checking a lease in one request and uploading in another would leave a race.

### Why not CRDT or CR-SQLite?

CRDT and CR-SQLite solve a different problem: simultaneous independent writes.
That requires conflict semantics, change exchange, compaction, and operational
tools. This app instead intentionally says that one person edits one copy at a
time.

If read-only users become common and merging becomes a genuine requirement,
design the sync protocol as a new feature. Do not casually bolt row merging onto
whole-file checkout.

## 7. R2 holds a bootstrap database, patchsets, and a head

R2 contains one bootstrap database, immutable numbered revision objects, and a
small publication head:

```text
burgy-notes/notes.sqlite3
burgy-notes/notes-head.json
burgy-notes/revisions/<generation>/<uuid>
```

Each revision PUT uses a fresh UUID object key and an `X-Notes-Created-At` ISO
timestamp. The publication head contains `generation` and an ordered
`revisionKeys` array. Entry zero is revision 1. A failed head update leaves an
orphan object that later clients never read; retrying creates a new UUID.

R2 is object storage, not a database lock service. The Durable Object provides
coordination; R2 provides durable bytes. A patchset written without its head
being advanced is unreachable and harmless to retry.

Uploads use conditional ETag behavior. A missing or changed precondition means
the client must reopen the cloud copy rather than blindly overwrite it.

## 8. Authentication is intentionally narrow

Google OAuth identifies the user. The Worker accepts only one verified email:
`jburgy@gmail.com`.

The Worker owns:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `SESSION_SECRET`

Never put those values in the browser, repository, Pages workflow, or
documentation.

The browser receives an HttpOnly session cookie. The session cookie uses
`SameSite=None; Secure` because `bur.gy` and the managed `workers.dev` hostname
are different sites.

Cloudflare Access was not used because the application currently owns a small,
working OAuth flow. If authentication becomes difficult to maintain, prefer
replacing that flow with a managed service rather than expanding the custom
security code.

## 9. Managed hostnames reduce DNS work

The frontend is hosted at:

```text
https://bur.gy/notes/
```

The Worker is hosted at:

```text
https://burgy-notes.jburgy.workers.dev
```

Using a managed Worker hostname avoids moving `bur.gy` into a Cloudflare zone
and avoids maintaining DNS records and certificates.

Do not add `notes-api.bur.gy` unless moving the existing DNS management model
becomes worthwhile.

## 10. Deployment boundaries

There are two deployments:

- Wrangler deploys the Worker, R2 binding, and Durable Object.
- GitHub Pages serves the static frontend.

A push to `main` runs both from one workflow, Worker first, because the
frontend relies on the Worker API. If the Worker deployment fails, the frontend
is not published.

The frontend can build without cloud access. Cloud deployment requires the
Cloudflare account and its stored Worker secrets.

Keep cloud integration behind the small `SyncClient` boundary. If it grows into
many condition branches, move it back toward these simple operations:

- session;
- acquire or renew lease;
- download database;
- upload bootstrap database, one patchset, or a head manifest;
- release lease.

## If future grug asks for more

Use this order:

1. Measure the current database size and number of upload requests.
2. Fix the concrete problem.
3. Prefer one simple mechanism.
4. Require a user-visible reason for adding a background protocol.

Do not add WAL streaming, CRDT synchronization, persistent editor transactions,
multiple note formats, or a pile of hidden backups merely because the
underlying tools support them.
