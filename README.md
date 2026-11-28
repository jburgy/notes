# Notes

A local-first web notes editor for <https://bur.gy/notes>. Notes are rows in a
real SQLite application file. The browser edits SQLite with official SQLite
WASM, persists serialized snapshots in the Origin Private File System (OPFS),
and optionally synchronizes the snapshot to Cloudflare R2 through an
authenticated Worker.

## Components

- **SQLite data model:** [`@sqlite.org/sqlite-wasm`](https://github.com/sqlite/sqlite-wasm)
  follows SQLite's
  [application file format guidance](https://www.sqlite.org/appfileformat.html).
- **Markdown editing:** [Milkdown](https://milkdown.dev/) provides a rich-text
  editor backed by ProseMirror and Markdown/Remark.
- **Org mode:** notes can switch between Milkdown Markdown and an Org source
  editor. A native Org AST-to-ProseMirror bridge is a planned enhancement.
- **Client storage:** the browser OPFS API stores a serialized SQLite file.
  This intentionally avoids SQLite's SharedArrayBuffer-backed OPFS VFS because
  GitHub Pages cannot set the required `Cross-Origin-Opener-Policy` and
  `Cross-Origin-Embedder-Policy` headers.
- **Remote storage:** [Cloudflare R2](https://developers.cloudflare.com/r2/)
  has a free tier of 10 GB-month of Standard storage, one million Class A
  operations, ten million Class B operations, and no egress fee.
- **Authentication:** a Cloudflare Worker performs the Google OAuth code flow
  with PKCE. Only `jburgy@gmail.com` is accepted, and Google/client secrets stay
  on the Worker.
- **Conflict handling:** uploads use ETags. A different remote snapshot is
  downloaded and the user is asked before replacing the local database; the
  local file is preserved in OPFS as a conflict backup.

Datasette is not the right fit for this client-first application because it is
principally a server-side read/exploration product. Datasette's ideas about
portable SQLite files remain useful, but not its runtime.

## Current synchronization model

Version one synchronizes **whole database snapshots**. It is designed for a
single user's sequential editing across devices, not simultaneous editing on
multiple tabs. ETag checks detect a stale snapshot but cannot make two
independent R2 writes atomic.

For true multi-master, offline, simultaneous editing, the next step is
[CR-SQLite](https://vlcn.io/docs/cr-sqlite/intro): make the replicated tables
CRDT-backed, exchange CR-SQLite changesets, and periodically materialize an R2
snapshot. Another option is to store immutable operation objects in R2 and
replay them locally. Do not pretend that last-write-wins whole-file copying is
CRDT synchronization.

## Local development

```sh
npm install
npm run dev
```

Run all frontend and Worker checks with:

```sh
npm run check
```

## Deploy the frontend

The Pages workflow builds the site with `/notes/` as its base path and deploys
`dist/`. After the first push, select **GitHub Actions** as the Pages source in
repository settings if GitHub has not already done so.

The user site at `jburgy/jburgy.github.io` owns `bur.gy`, so this project Pages
site resolves below it at:

<https://bur.gy/notes/>

## Configure Google authentication and R2

1. Create a Cloudflare R2 bucket named `burgy-notes`.
2. Create a Google OAuth web application.
3. Register `https://notes-api.bur.gy/auth/callback` as an authorized redirect
   URI.
4. Set `notes-api.bur.gy` as a Cloudflare custom domain for the Worker.
5. Store Worker secrets without committing them:

   ```sh
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET
   ```

6. Deploy:

   ```sh
   npm run worker:deploy
   ```

`SESSION_SECRET` should be a random value with at least 32 bytes of entropy.
The allowlist and origins live in `wrangler.toml`; rotate the Google client
secret if it is ever exposed.

R2 and Workers both have usage limits on their free plans. The identity
allowlist currently limits synchronization to one user, so normal personal
notes usage stays well inside R2's included requests and storage.
