# Notes

A local-first web notes editor for <https://bur.gy/notes>. Notes are rows in a
real SQLite application file. The browser edits SQLite with official SQLite
WASM, persists serialized snapshots in the Origin Private File System (OPFS),
and optionally checks the snapshot out from Cloudflare R2 through an
authenticated Worker.

See [DESIGN.md](./DESIGN.md) for the short, grug-oriented rationale behind the
storage, editor, and synchronization decisions.

## Components

- **SQLite data model:** [`@sqlite.org/sqlite-wasm`](https://github.com/sqlite/sqlite-wasm)
  follows SQLite's
  [application file format guidance](https://www.sqlite.org/appfileformat.html).
- **Markdown editing:** a two-column view combines a CodeMirror source editor
  with a rendered preview. Preview updates are debounced and sanitized.
- **Search:** SQLite FTS5 indexes note titles and Markdown content for the
  sidebar search box.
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
- **Single writer:** a Durable Object grants one ten-minute, renewable write
  lease. Other devices can open the cloud database read-only.
- **Safe upload:** each revision uploads one immutable SQLite patchset, then
  advances a small ETag-protected head object. The Durable Object validates the
  lease for both writes.
- **Revision viewing:** each synchronized revision is available from the
  toolbar as a read-only historical note. The output-only button hides the
  Markdown source without affecting the editor state.
- **Safe cloud open:** logically identical cloud and local notes reuse the
  current OPFS file without a prompt or backup. Local edits made since the last
  sync are kept and uploaded if the cloud has not changed. Otherwise a differing
  cloud copy prompts before replacement and preserves one recovery file named
  `notes-before-cloud.sqlite3`.
- **One tab at a time:** tabs share one OPFS file, so a second tab waits until
  the first one closes.

Datasette is not the right fit for this client-first application because it is
principally a server-side read/exploration product.

## Current synchronization model

Synchronization uploads one complete database on first use, then sends a
small sequence of SQLite Session Extension patchsets instead of copying the
database again. Other clients combine the bootstrap database and every patchset
through the selected revision. Historical revisions are informational and
read-only; they do not fork or alter the current cloud head. The first client
to acquire the lease receives read/write access; later clients receive a
read-only cloud copy. A write lease expires after ten minutes and the writer
renews it every minute while the page is open.

This is old-style checkout, not merging: a second writer waits for the lease or
continues in read-only mode. WAL streaming and CRDT synchronization are not
part of the model.

## Local development

```sh
npm install
npm run dev
```

Run all frontend and Worker checks with:

```sh
npm run check
```

## Deploy

A push to `main` tests the project, deploys the Worker, then publishes the
frontend. The workflow builds the site with `/notes/` as its base path and deploys
`dist/`. After the first push, select **GitHub Actions** as the Pages source in
repository settings if GitHub has not already done so.

The user site at `jburgy/jburgy.github.io` owns `bur.gy`, so this project Pages
site resolves below it at:

<https://bur.gy/notes/>

## Configure Google authentication and R2

1. Create a Cloudflare R2 bucket named `burgy-notes`.
2. The first Worker deployment creates the SQLite-backed Durable Object class
   declared in `wrangler.toml`; no separate Durable Object database is needed.
3. Create a Google OAuth web application.
4. Register
   `https://burgy-notes.jburgy.workers.dev/auth/callback` as an authorized redirect
   URI.
5. Store Worker secrets without committing them:

   ```sh
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET
   ```

6. Create a Cloudflare API token from the **Edit Cloudflare Workers** template,
   limited to this account. Store it and the account ID where only `main` can
   read them:

   ```sh
   gh secret set CLOUDFLARE_API_TOKEN --env github-pages
   gh secret set CLOUDFLARE_ACCOUNT_ID --env github-pages
   ```

7. Push to `main`, or deploy the Worker by hand with `npm run worker:deploy`.

`SESSION_SECRET` should be a random value with at least 32 bytes of entropy.
The allowlist and origins live in `wrangler.toml`; rotate the Google client
secret if it is ever exposed.

R2 and Workers both have usage limits on their free plans. The identity
allowlist currently limits synchronization to one user, so normal personal
notes usage stays well inside R2's included requests and storage.
