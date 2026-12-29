// One wish, one step back. A copy of the project's files as they were last seen lies outside the project. What an agent
// has changed in a round is what differs from it at the end of that round. Nothing here needs git, or touches it.
import { spawnSync } from 'node:child_process'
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

/** What a package makes of itself lies beside its manifest under these names. Elsewhere they are names like any other. */
const MADE = new Set(['dist', 'build', 'out', 'coverage'])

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
/** Of a wish that was finished once and goes on: `now` is what the file was when it went on. */
interface Good extends Kept {
  now?: string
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

  /** The project's files. Others may write there at the same time, so any of them can be gone a moment later. */
  private list(): Map<string, Seen> {
    const out = new Map<string, Seen>()
    const walk = (folder: string) => {
      const all = unlessGone(() => readdirSync(join(this.root, folder), { withFileTypes: true })) ?? []
      const made = (name: string) =>
        name === 'node_modules' || (MADE.has(name) && all.some(e => e.name === 'package.json'))
      for (const e of all) {
        if (e.name.startsWith('.') || (e.isDirectory() ? made(e.name) : e.name.endsWith('.log'))) continue
        const path = folder ? `${folder}/${e.name}` : e.name
        // A link leads somewhere that is not this project's.
        if (e.isDirectory()) walk(path)
        else if (e.isFile()) {
          const s = statSync(join(this.root, path), { throwIfNoEntry: false })
          if (s) out.set(path, { size: s.size, time: s.mtimeMs, touched: s.ctimeMs })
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
    // First, as a name that is only written differently now may be the same file.
    const gone = [...this.seen.keys()].filter(path => !now.has(path))
    for (const path of gone) {
      rmSync(join(this.home, 'now', path), { force: true })
      this.seen.delete(path)
    }
    const bare = copy(
      out.map(path => [join(this.root, path), join(this.home, 'now', path)]),
      LARGE,
    )
    for (const path of out) this.seen.set(path, { ...now.get(path)!, bare: bare.has(join(this.root, path)) })
    out.push(...gone)
    if (out.length) writeFileSync(join(this.home, 'now.json'), JSON.stringify([...this.seen]))
    return out
  }

  private differs(path: string, s: Seen): boolean {
    const old = this.seen.get(path)
    if (!old) return true
    if (old.size === s.size && old.time === s.time && (old.bare || old.touched === s.touched)) return false
    return !!old.bare || !same(join(this.root, path), join(this.home, 'now', path))
  }

  private file(id: number, kind = '') {
    return join(this.home, 'kept', `${id}${kind}.json`)
  }
  private read<T extends Kept>(id: number, kind?: string): T[] {
    const file = this.file(id, kind)
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  }

  /** Everything that is new since the last look belongs to this wish. Returns all that the wish has changed so far, and
   *  whether any of it is new. `until`: what was touched later than this is somebody else's. */
  keep(id: number, until = Infinity): { changes: Change[]; more: boolean } {
    let kept = this.read(id)
    const now = this.list()
    const paths = [...now]
      .filter(([path, s]) => s.touched <= until && this.differs(path, s))
      .map(([path]) => path)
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
    writeFileSync(this.file(id), JSON.stringify(kept))
    this.look()
    return { changes: kept.map(changeOf), more: paths.length > 0 }
  }

  private store(file: string): string | undefined {
    const name = hash(file)
    if (!name) return
    const to = join(this.home, 'kept', name)
    if (!existsSync(to)) copy([[file, to]])
    return existsSync(to) ? name : undefined
  }

  /** These return how many files are others now. */
  undo(id: number): number {
    return this.move(this.read(id).map(k => ({ ...k, from: k.after, to: k.before })))
  }
  redo(id: number): number {
    return this.move(this.read(id).map(k => ({ ...k, from: k.before, to: k.after })))
  }

  /** The wish was finished and goes on. If that comes to nothing, `back` leads here. */
  mark(id: number) {
    const good = this.read(id).map(k => ({ ...k, now: this.store(join(this.root, k.path)) }))
    writeFileSync(this.file(id, '.good'), JSON.stringify(good))
  }
  unmark(id: number) {
    rmSync(this.file(id, '.good'), { force: true })
  }
  marked(id: number) {
    return existsSync(this.file(id, '.good'))
  }
  /** Only what came after the mark is taken back. Returns what the wish has changed then, too. */
  back(id: number): { changes: Change[]; moved: number } {
    const [all, good] = [this.read(id), this.read<Good>(id, '.good')]
    const [last, then] = [all, good].map(list => new Map(list.map(k => [k.path, k]))) as [
      Map<string, Kept>,
      Map<string, Good>,
    ]
    const moved = this.move(
      [...new Set([...last.keys(), ...then.keys()])].map(path => {
        const [l, g] = [last.get(path), then.get(path)]
        // What is not on the list any more is as it was before the wish.
        return {
          path,
          from: l ? l.after : g!.before,
          to: g ? g.now : l!.before,
          mixed: !g && l!.mixed,
        }
      }),
    )
    const kept = good.map(({ now: _, ...k }) => k)
    writeFileSync(this.file(id), JSON.stringify(kept))
    this.unmark(id)
    return { changes: kept.map(changeOf), moved }
  }

  private move(steps: { path: string; from?: string; to?: string; mixed?: boolean }[]): number {
    const all = steps.filter(k => k.from !== k.to || k.mixed)
    const file = (path: string) => join(this.root, path)
    // By their names as they are written. A disk may not tell `Car.js` from `car.js`.
    const there = this.list()
    const now = (path: string) => (there.has(path) ? hash(file(path)) : undefined)
    const other = all.filter(k => k.mixed || now(k.path) !== k.from)
    // Nobody's later work is written over. What the project makes by itself, and git knows as such, is nobody's.
    const made = other.length ? this.ignored(other.map(k => k.path)) : new Set()
    const theirs = other.filter(k => !made.has(k.path))
    if (theirs.length) throw new Conflict(theirs.map(k => k.path))
    const mine = all.filter(k => !made.has(k.path))
    for (const k of mine) if (!k.to) rmSync(file(k.path), { force: true })
    for (const k of mine) if (k.to) replace(join(this.home, 'kept', k.to), file(k.path))
    this.look()
    return mine.length
  }

  private ignored(paths: string[]): Set<string> {
    const args = ['check-ignore', '-z', '--stdin']
    // It says no by ending with 1, and that it is no repository with 128.
    const { stdout } = spawnSync('git', args, { cwd: this.root, input: paths.join('\0'), encoding: 'utf8' })
    return new Set((stdout ?? '').split('\0'))
  }
}

const changeOf = ({ path, before, after }: Kept): Change => ({
  path,
  kind: before === undefined ? 'new' : after === undefined ? 'gone' : 'changed',
})

/** Nothing if the file is gone. To look first whether it is there would leave time for it to go. */
function unlessGone<T>(f: () => T): T | undefined {
  try {
    return f()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
const read = (file: string) => unlessGone(() => readFileSync(file))
const hash = (file: string) => {
  const bytes = read(file)
  return bytes && createHash('sha256').update(bytes).digest('hex')
}
function same(a: string, b: string) {
  const [one, other] = [read(a), read(b)]
  return !!one && !!other && one.equals(other)
}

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
    const { dev, size } = statSync(from, { throwIfNoEntry: false }) ?? {}
    if (size === undefined) continue
    // Node never shares room on macOS. The system's own command does, on the same disk.
    if (process.platform === 'darwin' && dev === statSync(dirname(to)).dev) {
      if (basename(from) === basename(to))
        folders.set(dirname(to), [...(folders.get(dirname(to)) ?? []), from])
      else if (spawnSync('/bin/cp', ['-c', from, to]).status) copyOne(from, to)
    } else if (size <= most) copyOne(from, to)
    else
      try {
        copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE)
      } catch {
        out.add(from)
      }
  }
  for (const [to, names] of folders)
    for (let i = 0; i < names.length; i += 200) {
      const some = names.slice(i, i + 200)
      if (!spawnSync('/bin/cp', ['-c', ...some, `${to}/`]).status) continue
      for (const f of some) if (!existsSync(join(to, basename(f)))) copyOne(f, join(to, basename(f)))
    }
  return out
}

const copyOne = (from: string, to: string) =>
  unlessGone(() => copyFileSync(from, to, constants.COPYFILE_FICLONE))

/** Nobody ever reads half a file. */
function replace(from: string, to: string) {
  const beside = join(dirname(to), `.${randomUUID()}`)
  copy([[from, beside]])
  renameSync(beside, to)
}
