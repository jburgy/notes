import { describe, expect, it } from 'vitest'
import { NotesDatabase } from '../src/database'

describe('NotesDatabase', () => {
  it('exports byte-identical current-version databases after reopen', async () => {
    const first = await NotesDatabase.open()
    first.create('Test', '# Stable')
    const snapshot = first.export()
    first.close()

    const second = await NotesDatabase.open(snapshot)
    const reopened = second.export()
    second.close()

    expect(reopened).toEqual(snapshot)
  })

  it('finds words in note titles and Markdown content', async () => {
    const database = await NotesDatabase.open()
    database.create('Cooking', '# Dinner\n\nFresh basil pesto')
    database.create('Work', 'Prepare the launch checklist')

    expect(database.search('basil').map((note) => note.title)).toEqual(['Cooking'])
    expect(database.search('launch').map((note) => note.title)).toEqual(['Work'])
    expect(database.search('cook').map((note) => note.title)).toEqual(['Cooking'])
    expect(database.search('missing')).toEqual([])
    database.close()
  })

  it('keeps full-text results current after update and delete', async () => {
    const database = await NotesDatabase.open()
    const note = database.create('Draft', 'old phrase')
    note.content = 'replacement wording'
    database.update(note)

    expect(database.search('old')).toEqual([])
    expect(database.search('replacement').map((item) => item.id)).toEqual([note.id])

    database.remove(note.id)
    expect(database.search('replacement')).toEqual([])
    database.close()
  })

  it('treats punctuation in search text as literal input', async () => {
    const database = await NotesDatabase.open()
    database.create('Punctuation', 'Use C++ and "quoted" words')

    expect(database.search('C++').map((note) => note.title)).toEqual(['Punctuation'])
    expect(database.search('quoted').map((note) => note.title)).toEqual(['Punctuation'])
    database.close()
  })

  it('replays updates and deletes over bootstrap notes', async () => {
    const source = await NotesDatabase.open()
    const retained = source.create('Retained', 'old bootstrap phrase')
    const removed = source.create('Removed', 'deleted bootstrap phrase')
    const bootstrap = source.export()

    const target = await NotesDatabase.open(bootstrap)
    source.startPatchset()
    retained.title = 'Updated'
    retained.content = 'replacement bootstrap wording'
    source.update(retained)
    source.remove(removed.id)
    const patchset = source.patchset()

    target.applyPatchset(patchset)

    expect(patchset.byteLength).toBeGreaterThan(0)
    expect(target.list().map((item) => item.title)).toEqual(['Updated'])
    expect(target.hasSameNotes(source)).toBe(true)
    expect(target.search('old')).toEqual([])
    expect(target.search('deleted')).toEqual([])
    expect(target.search('replacement').map((item) => item.id)).toEqual([retained.id])
    source.close()
    target.close()
  })

  it('builds the patchset that brings an older cloud copy up to date', async () => {
    const local = await NotesDatabase.open()
    const edited = local.create('Edited', 'before')
    const removed = local.create('Removed', 'gone soon')
    local.create('Untouched', 'same')
    const cloudSnapshot = local.export()
    edited.content = 'after'
    local.update(edited)
    local.remove(removed.id)
    local.create('Added', 'new')

    const base = await NotesDatabase.open(cloudSnapshot)
    const patchset = local.patchsetFrom(base)
    const cloud = await NotesDatabase.open(cloudSnapshot)
    cloud.applyPatchset(patchset)

    expect(cloud.hasSameNotes(local)).toBe(true)
    expect(cloud.noteIds()).toEqual(local.noteIds())
    expect(new TextDecoder().decode(patchset)).not.toContain('Untouched')
    for (const database of [local, base, cloud]) database.close()
  })
})
