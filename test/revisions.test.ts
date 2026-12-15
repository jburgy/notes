import { describe, expect, it } from 'vitest'
import { Revisions } from '../src/revisions'

describe('Revisions', () => {
  it('keeps a later local edit dirty after an older save finishes', () => {
    const revisions = new Revisions()
    const first = revisions.changed()
    revisions.changed()

    revisions.savedLocal(first)

    expect(revisions.localDirty).toBe(true)
    revisions.savedLocal(revisions.current)
    expect(revisions.localDirty).toBe(false)
  })

  it('keeps a later edit pending after an older cloud upload finishes', () => {
    const revisions = new Revisions()
    const first = revisions.changed()
    revisions.changed()

    revisions.savedCloud(first)

    expect(revisions.cloudDirty).toBe(true)
    revisions.savedCloud(revisions.current)
    expect(revisions.cloudDirty).toBe(false)
  })

  it('can mark an empty cloud database as needing its first upload', () => {
    const revisions = new Revisions()

    revisions.cloudMissing()

    expect(revisions.cloudDirty).toBe(true)
  })
})
