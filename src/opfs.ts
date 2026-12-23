const DATABASE_NAME = 'notes.sqlite3'

export async function readLocalSnapshot() {
  try {
    const root = await navigator.storage.getDirectory()
    const handle = await root.getFileHandle(DATABASE_NAME)
    const file = await handle.getFile()
    return new Uint8Array(await file.arrayBuffer())
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      return undefined
    }
    throw error
  }
}

export async function writeLocalSnapshot(data: Uint8Array, filename = DATABASE_NAME) {
  const root = await navigator.storage.getDirectory()
  const handle = await root.getFileHandle(filename, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(data as BlobPart)
    await writable.close()
  } catch (error) {
    await writable.abort()
    throw error
  }
}
