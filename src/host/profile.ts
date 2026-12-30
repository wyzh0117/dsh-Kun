import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function directory(parent: string, name: string) {
  mkdirSync(parent, { recursive:true, mode:0o700 })
  const path = join(realpathSync(parent), name)
  mkdirSync(path, { recursive:true, mode:0o700 })
  if (realpathSync(path) !== path) throw new Error('Kun 数据目录被重定向，已停止。')
  return path
}

export function database(dir: string, name: string, initialize: (db: DatabaseSync) => void) {
  const path = join(dir,name)
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Kun 数据文件不安全，已停止。')
    if (stat.mode & 0o077) fchmodSync(fd,0o600)
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  try {
    initialize(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
