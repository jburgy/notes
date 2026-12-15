export class Revisions {
  current = 0
  local = 0
  cloud = 0

  get localDirty() {
    return this.local < this.current
  }

  get cloudDirty() {
    return this.cloud < this.current
  }

  changed() {
    this.current += 1
    return this.current
  }

  savedLocal(revision: number) {
    this.local = Math.max(this.local, revision)
  }

  savedCloud(revision: number) {
    this.cloud = Math.max(this.cloud, revision)
  }

  cloudMatches() {
    this.cloud = this.current
  }

  cloudMissing() {
    this.cloud = this.current - 1
  }
}
