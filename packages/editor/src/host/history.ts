// One wish, one step back. A copy of the project's files as they were last seen lies outside the project. What an agent
// has changed in a round is what differs from it at the end of that round. Nothing here needs git, or touches it.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Change } from '../messages.ts'

/** Folders that are made from the project, or that belong to other tools. */
const NOT = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])

/** Where a disk can't share the room of a file, one that is larger than this is not copied. */
const LARGE = 64 * 2 ** 20

interface Seen {
  size: number
  time: number
  /** Goes on even when somebody sets the time back. */
  touched: number
  /** There is no copy of it. */
  bare?: boolean
}
/** A file before and after a wish, by the names of the copies. Nothing where there was no file. */
interface Kept {
  path: string
  before?: string
  after?: string
  /** It can't be taken back, as somebody else has worked on it between two rounds of the wish or there is no copy. */
  mixed?: boolean
}

/** Changed by somebody else since. */
export class Conflict extends Error {
  readonly paths: string[]
  constructor(paths: string[]) {
    super(`Changed since: ${paths.join(', ')}`)
    this.paths = paths
  }
}

export class History {
  private readonly root: string
  private readonly home: string
  private readonly seen: Map<string, Seen>

  /** `home`: where the copies go. `goOn`: the agent was at work when the editor ended, so what is different from the
   *  copies now is still to be kept. */
  constructor(root: string, home: string, goOn = false) {
    this.root = root
    this.home = home
    const list = join(home, 'now.json')
    mkdirSync(join(home, 'kept'), { recursive: true })
    this.seen = new Map(goOn && existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : [])
    if (this.seen.size) return
    rmSync(join(home, 'now'), { recursive: true, force: true })
    this.look()
  }

  private list(): Map<string, Seen> {
    const out = new Map<string, Seen>()
    const walk = (folder: string) => {
      for (const e of readdirSync(join(this.root, folder), { withFileTypes: true })) {
        if (e.name.startsWith('.') || (e.isDirectory() && NOT.has(e.name))) continue
        const path = folder ? `${folder}/${e.name}` : e.name
        // A link leads somewhere that is not this project's.
        if (e.isDirectory()) walk(path)
        else if (e.isFile()) {
          const { size, mtimeMs, ctimeMs } = statSync(join(this.root, path))
          out.set(path, { size, time: mtimeMs, touched: ctimeMs })
        }
      }
    }
    walk('')
    return out
  }

  /** What is there now is how things are: the creator's own work between two rounds is part of no wish. Returns what is
   *  new since the last look. */
  look(): string[] {
    const now = this.list()
    const out = [...now].filter(([path, s]) => this.differs(path, s)).map(([path]) => path)
    const bare = copy(
      out.map(path => [join(this.root, path), join(this.home, 'now', path)]),
      LARGE,
    )
    for (const path of out) this.seen.set(path, { ...now.get(path)!, bare: bare.has(join(this.root, path)) })
    for (const path of [...this.seen.keys()])
      if (!now.has(path)) {
        rmSync(join(this.home, 'now', path), { force: true })
        this.seen.delete(path)
        out.push(path)
      }
    if (out.length) writeFileSync(join(this.home, 'now.json'), JSON.stringify([...this.seen]))
    return out
  }

  private differs(path: string, s: Seen): boolean {
    const old = this.seen.get(path)
    if (!old) return true
    if (old.size === s.size && old.time === s.time && (old.bare || old.touched === s.touched)) return false
    return !!old.bare || !same(join(this.root, path), join(this.home, 'now', path))
  }

  /** Everything that is new since the last look belongs to this wish. Returns all that the wish has changed so far, and
   *  whether any of it is new. */
  keep(id: number): { changes: Change[]; more: boolean } {
    const file = join(this.home, 'kept', `${id}.json`)
    let kept: Kept[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
    const now = this.list()
    const paths = [...now].filter(([path, s]) => this.differs(path, s)).map(([path]) => path)
    for (const path of this.seen.keys()) if (!now.has(path)) paths.push(path)
    for (const path of paths.sort()) {
      const old = this.seen.get(path)
      const before = old && !old.bare ? this.store(join(this.home, 'now', path)) : undefined
      const after = now.has(path) ? this.store(join(this.root, path)) : undefined
      const known = kept.find(k => k.path === path)
      if (known) {
        if (known.after !== before) known.mixed = true
        known.after = after
      } else kept.push({ path, before, after, mixed: old?.bare })
    }
    kept = kept.filter(k => k.before !== k.after || k.mixed)
    writeFileSync(file, JSON.stringify(kept))
    this.look()
    const kind = ({ before, after }: Kept) =>
      before === undefined ? 'new' : after === undefined ? 'gone' : 'changed'
    return { changes: kept.map(k => ({ path: k.path, kind: kind(k) })), more: paths.length > 0 }
  }

  private store(file: string): string {
    const name = hash(file)
    const to = join(this.home, 'kept', name)
    if (!existsSync(to)) copy([[file, to]])
    return name
  }

  undo(id: number) {
    this.swap(id, 'after', 'before')
  }
  redo(id: number) {
    this.swap(id, 'before', 'after')
  }

  private swap(id: number, from: 'before' | 'after', to: 'before' | 'after') {
    const kept: Kept[] = JSON.parse(readFileSync(join(this.home, 'kept', `${id}.json`), 'utf8'))
    const file = (path: string) => join(this.root, path)
    const now = (path: string) => (existsSync(file(path)) ? hash(file(path)) : undefined)
    const other = kept.filter(k => k.mixed || now(k.path) !== k[from])
    // Nobody's later work is written over.
    if (other.length) throw new Conflict(other.map(k => k.path))
    for (const k of kept)
      if (k[to]) replace(join(this.home, 'kept', k[to]), file(k.path))
      else rmSync(file(k.path), { force: true })
    this.look()
  }
}

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const same = (a: string, b: string) => existsSync(b) && readFileSync(a).equals(readFileSync(b))

/** Copies that share their room with the original until one of the two changes, where the disk can do that. Where it
 *  can't, files larger than `most` are left out and returned. */
function copy(files: [from: string, to: string][], most = Infinity): Set<string> {
  const out = new Set<string>()
  /** By folder, for the files that keep their names. */
  const folders = new Map<string, string[]>()
  for (const [from, to] of files) {
    mkdirSync(dirname(to), { recursive: true })
    // One that nobody may write to would be in the way.
    rmSync(to, { force: true })
    const { dev, size } = statSync(from)
    // Node never shares room on macOS. The system's own command does, on the same disk.
    if (process.platform === 'darwin' && dev === statSync(dirname(to)).dev) {
      if (basename(from) !== basename(to)) execFileSync('/bin/cp', ['-c', from, to])
      else folders.set(dirname(to), [...(folders.get(dirname(to)) ?? []), from])
    } else if (size <= most) copyFileSync(from, to, constants.COPYFILE_FICLONE)
    else
      try {
        copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE)
      } catch {
        out.add(from)
      }
  }
  for (const [to, names] of folders)
    for (let i = 0; i < names.length; i += 200)
      execFileSync('/bin/cp', ['-c', ...names.slice(i, i + 200), `${to}/`])
  return out
}

/** Nobody ever reads half a file. */
function replace(from: string, to: string) {
  const beside = join(dirname(to), `.${randomUUID()}`)
  copy([[from, beside]])
  renameSync(beside, to)
}
