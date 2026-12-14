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
})
