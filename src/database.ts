import sqlite3InitModule, {
  type Database,
  type Sqlite3Static,
  type SqlValue,
} from '@sqlite.org/sqlite-wasm'

export interface Note {
  id: string
  title: string
  content: string
  createdAt: string
  updatedAt: string
}

export class NotesDatabase {
  readonly version: string
  private readonly sqlite3: Sqlite3Static
  private readonly connection: Database
  private session: number | undefined

  private constructor(sqlite3: Sqlite3Static, connection: Database) {
    this.sqlite3 = sqlite3
    this.connection = connection
    this.version = sqlite3.version.libVersion
    this.migrate()
  }

  static async open(snapshot?: Uint8Array) {
    const sqlite3 = await sqlite3InitModule()
    const connection = new sqlite3.oo1.DB(':memory:', 'c')

    if (snapshot?.byteLength) {
      const buffer = new Uint8Array(snapshot.byteLength + 16 * 1024 * 1024)
      buffer.set(snapshot)
      const pointer = sqlite3.wasm.allocFromTypedArray(buffer)
      const result = sqlite3.capi.sqlite3_deserialize(
        requiredPointer(connection),
        'main',
        pointer,
        snapshot.byteLength,
        buffer.byteLength,
        sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE |
          sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE,
      )
      if (result !== sqlite3.capi.SQLITE_OK) {
        connection.close()
        throw new Error(`Could not open SQLite snapshot (error ${result})`)
      }
    }

    return new NotesDatabase(sqlite3, connection)
  }

  list(): Note[] {
    return this.connection
      .selectObjects(
        `SELECT id, title, content, created_at, updated_at
         FROM notes
         ORDER BY updated_at DESC`,
      )
      .map(toNote)
  }

  search(query: string): Note[] {
    const match = searchExpression(query)
    if (!match) return this.list()

    return this.connection
      .selectObjects(
        `SELECT notes.id, notes.title, notes.content, notes.created_at, notes.updated_at
         FROM notes_fts
         JOIN notes ON notes.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ?
         ORDER BY bm25(notes_fts), notes.updated_at DESC`,
        [match],
      )
      .map(toNote)
  }

  get(id: string): Note | undefined {
    const row = this.connection.selectObject(
      `SELECT id, title, content, created_at, updated_at
       FROM notes
       WHERE id = ?`,
      [id],
    )
    return row ? toNote(row) : undefined
  }

  noteIds() {
    return new Set(this.connection.selectValues('SELECT id FROM notes') as string[])
  }

  hasSameNotes(other: NotesDatabase) {
    return JSON.stringify(this.rowsById()) === JSON.stringify(other.rowsById())
  }

  private rowsById() {
    return this.connection.selectObjects(
      `SELECT id, title, content, created_at, updated_at
       FROM notes
       ORDER BY id`,
    )
  }

  create(title: string, content = '') {
    const now = new Date().toISOString()
    const note: Note = {
      id: crypto.randomUUID(),
      title,
      content,
      createdAt: now,
      updatedAt: now,
    }
    this.connection.exec({
      sql: `INSERT INTO notes (id, title, content, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)`,
      bind: [
        note.id,
        note.title,
        note.content,
        note.createdAt,
        note.updatedAt,
      ],
    })
    return note
  }

  update(note: Note) {
    note.updatedAt = new Date().toISOString()
    this.connection.exec({
      sql: `UPDATE notes
            SET title = ?, content = ?, updated_at = ?
            WHERE id = ?`,
      bind: [note.title, note.content, note.updatedAt, note.id],
    })
  }

  remove(id: string) {
    this.connection.exec({ sql: 'DELETE FROM notes WHERE id = ?', bind: [id] })
  }

  export() {
    return this.sqlite3.capi.sqlite3_js_db_export(requiredPointer(this.connection))
  }

  startPatchset() {
    this.stopPatchset()
    const output = this.sqlite3.wasm.alloc(4)
    try {
      const result = this.sqlite3.capi.sqlite3session_create(
        requiredPointer(this.connection),
        'main',
        output,
      )
      this.sqliteResult(result, 'start patchset session')
      this.session = this.sqlite3.wasm.peek32(output)
      const attached = this.sqlite3.capi.sqlite3session_attach(this.session, 'notes')
      this.sqliteResult(attached, 'attach notes to patchset session')
    } catch (error) {
      this.stopPatchset()
      throw error
    } finally {
      this.sqlite3.wasm.dealloc(output)
    }
  }

  patchset() {
    if (this.session === undefined) {
      throw new Error('Patchset session is not active')
    }

    const sizeOutput = this.sqlite3.wasm.alloc(4)
    const dataOutput = this.sqlite3.wasm.alloc(4)
    try {
      const result = this.sqlite3.capi.sqlite3session_patchset(
        this.session,
        sizeOutput,
        dataOutput,
      )
      this.sqliteResult(result, 'create patchset')
      const size = this.sqlite3.wasm.peek32(sizeOutput)
      const data = this.sqlite3.wasm.peek32(dataOutput)
      if (!data) return new Uint8Array()
      try {
        return new Uint8Array(this.sqlite3.wasm.heap8u().slice(data, data + size))
      } finally {
        this.sqlite3.capi.sqlite3_free(data)
      }
    } finally {
      this.sqlite3.wasm.dealloc(sizeOutput)
      this.sqlite3.wasm.dealloc(dataOutput)
    }
  }

  /** Returns the patchset that turns `base` into this database, updating `base`. */
  patchsetFrom(base: NotesDatabase) {
    base.startPatchset()
    const ownIds = this.noteIds()
    for (const id of base.noteIds()) {
      if (!ownIds.has(id)) base.remove(id)
    }
    for (const note of this.list()) {
      base.connection.exec({
        sql: `INSERT INTO notes (id, title, content, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (id) DO UPDATE SET
                title = excluded.title,
                content = excluded.content,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at`,
        bind: [note.id, note.title, note.content, note.createdAt, note.updatedAt],
      })
    }
    return base.patchset()
  }

  applyPatchset(patchset: Uint8Array) {
    if (!patchset.byteLength) return
    const data = this.sqlite3.wasm.allocFromTypedArray(patchset)
    try {
      const result = this.sqlite3.capi.sqlite3changeset_apply(
        requiredPointer(this.connection),
        patchset.byteLength,
        data,
        0,
        0,
        0,
      )
      this.sqliteResult(result, 'apply patchset')
    } finally {
      this.sqlite3.wasm.dealloc(data)
    }
  }

  close() {
    this.stopPatchset()
    this.connection.close()
  }

  private stopPatchset() {
    if (this.session === undefined) return
    this.sqlite3.capi.sqlite3session_delete(this.session)
    this.session = undefined
  }

  private sqliteResult(result: number, action: string) {
    if (result !== this.sqlite3.capi.SQLITE_OK) {
      throw new Error(`Could not ${action} (error ${result})`)
    }
  }

  private migrate() {
    this.connection.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)

    const hasFormat = this.connection.selectValue(
      "SELECT count(*) FROM pragma_table_info('notes') WHERE name = 'format'",
    )
    if (hasFormat) {
      this.connection.exec(`
        BEGIN;
        CREATE TABLE notes_v2 (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO notes_v2 (id, title, content, created_at, updated_at)
          SELECT id, title, content, created_at, updated_at FROM notes;
        DROP TABLE notes;
        ALTER TABLE notes_v2 RENAME TO notes;
        COMMIT;
      `)
    }
    const userVersion = this.connection.selectValue('PRAGMA user_version')
    if (typeof userVersion !== 'number' || userVersion > 3) {
      throw new Error(`Unsupported notes database version: ${userVersion}`)
    }
    if (userVersion < 3) {
      this.connection.exec(`
        BEGIN;
        CREATE VIRTUAL TABLE notes_fts USING fts5(
          title,
          content,
          content = 'notes',
          content_rowid = 'rowid'
        );
        CREATE TRIGGER notes_fts_after_insert AFTER INSERT ON notes BEGIN
          INSERT INTO notes_fts(rowid, title, content)
          VALUES (new.rowid, new.title, new.content);
        END;
        CREATE TRIGGER notes_fts_after_delete AFTER DELETE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content)
          VALUES ('delete', old.rowid, old.title, old.content);
        END;
        CREATE TRIGGER notes_fts_after_update AFTER UPDATE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content)
          VALUES ('delete', old.rowid, old.title, old.content);
          INSERT INTO notes_fts(rowid, title, content)
          VALUES (new.rowid, new.title, new.content);
        END;
        INSERT INTO notes_fts(notes_fts) VALUES ('rebuild');
        PRAGMA user_version = 3;
        COMMIT;
      `)
    }
  }
}

function requiredPointer(connection: Database) {
  if (connection.pointer === undefined) {
    throw new Error('SQLite connection is not open')
  }
  return connection.pointer
}

function toNote(row: Record<string, SqlValue>): Note {
  return {
    id: text(row.id),
    title: text(row.title),
    content: text(row.content),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  }
}

function text(value: SqlValue) {
  if (typeof value !== 'string') throw new Error('Invalid SQLite text value')
  return value
}

function searchExpression(query: string) {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"*`)
    .join(' AND ')
}
