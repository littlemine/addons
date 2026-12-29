// Carries a wish from the creator's words to a game that has it: the agent works, the change is checked, the game is
// loaded again and looked at, and what went wrong goes back to the agent. However many rounds that takes, it is one wish.
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Action, type State, type Tape, type Wish, current, goesOn } from '../messages.ts'
import { type Agent, Stopped } from './agent.ts'
import type { Answer } from './brief.ts'
import { look, mark, past, told } from './brief.ts'
import { added, types, unreadable } from './check.ts'
import { Conflict, History, save } from './history.ts'

/** So often the agent gets its own mistakes back. */
const MENDS = 2
/** So long after its last sign of life, in milliseconds, what changes can still be the agent's work. */
const LATE = 60_000
/** So many pages get a tape before the game is back. */
const PAGES = 3

export interface DeskOptions {
  root: string
  /** Where the editor keeps what it has to remember about this game. */
  home: string
  work: string
  game: string
  name: string
  agentName: string
  models: boolean
  agent: Agent
  /** Where a line of a served script is in the project. */
  source(address: string): Promise<string | undefined>
  /** Something has changed that the editor's page shows. */
  changed(state: State): void
}

type Loaded = Extract<Action, { do: 'loaded' }>
const wordsOf = ({ said }: Wish) => said.findLast(s => s.by === 'creator')?.text ?? ''
/** An error is the same one wherever the server is and in whatever line it comes up. */
const plain = (error: string) => error.replace(/https?:\/\/[^/\s]+|\?[\w.=&%-]*|:\d+/g, '')
const isPicture = (data: string | undefined): data is string =>
  /^data:image\/jpeg;base64,[\w+/=]+$/.test(data ?? '')

export class Desk {
  readonly state: State
  private readonly options: DeskOptions
  private readonly history: History
  private news: string[] = []
  /** The wishes that the agent has heard of itself. Of those from before the editor was started it knows nothing. */
  private readonly heard = new Set<number>()
  private readonly known = new Set<string>()
  /** The project's type errors before the next wish, or before this one. Nothing if a wish had left some already. */
  private typesBefore?: Promise<string[] | undefined>
  private checking: Promise<unknown> = Promise.resolve()
  private halt = new AbortController()
  private loaded?: (l?: Loaded) => void
  private going?: Promise<void>
  /** Played when the game is loaded next. */
  private tape?: Tape
  private pages = 0
  /** Files have changed that the running game does not have yet. */
  private untried = false
  /** The running game has something of the last wish in it. */
  private tried = false
  /** What the creator saw when they said it. */
  private before?: string

  constructor(options: DeskOptions) {
    const { root, home, game, name, agentName, models } = options
    this.options = options
    mkdirSync(home, { recursive: true })
    const file = join(home, 'wishes.json')
    const wishes: Wish[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
    this.state = { project: name, game, agent: agentName, load: 0, wishes, models }
    const broken = current(this.state)
    // Only while the agent works, what changes is its work.
    const working = broken?.stage === 'working'
    this.history = new History(root, home, working)
    // A question can wait.
    if (broken && broken.stage !== 'asking') {
      // Whoever has worked here since the editor ended was not the agent.
      const until = statSync(file).mtimeMs + LATE
      if (working) broken.changes = this.history.keep(broken.id, until).changes
      broken.stage = 'failed'
      broken.doing = undefined
      broken.said.push({ by: 'agent', text: 'The editor ended in the middle of this.' })
      this.show()
    }
    if (!current(this.state) && !this.leftBroken) this.typesBefore = this.types()
  }

  /** One after the other. */
  private types(): Promise<string[] | undefined> {
    const { signal } = this.halt
    const { root, work } = this.options
    const mine = this.checking.then(() => types(root, join(work, 'types.json'), signal))
    this.checking = mine
    return mine
  }

  private get stopping() {
    return this.halt.signal.aborted
  }

  /** `keep`: whether it is worth to be remembered. Of what the agent does right now, only the time is. */
  private show(keep = true) {
    this.options.changed(this.state)
    const file = join(this.options.home, 'wishes.json')
    if (!keep) return utimesSync(file, new Date(), new Date())
    const wishes = this.state.wishes.map(w => ({ ...w, said: w.said.map(({ by, text }) => ({ by, text })) }))
    try {
      save(file, wishes)
    } catch (e) {
      // A full disk. The work itself can go on.
      console.error(`What was said could not be written down: ${(e as Error).message}`)
    }
  }

  /** The game has to be loaded again, as its files are others now. */
  private reload() {
    this.untried = false
    this.state.load++
  }

  /** What the game's page is to play. Vite loads a page again on its way when a package is new to it, so it can take
   *  more than one. */
  tapeForPage(): Tape | undefined {
    if (current(this.state)) this.tried = true
    return this.pages++ < PAGES ? this.tape : undefined
  }

  async act(action: Action): Promise<string | undefined> {
    const wish = current(this.state)
    if (action.do === 'loaded') {
      if (action.load !== this.state.load) return
      this.tape = undefined
      if (this.loaded) this.loaded(action)
      // The game as it was before the wish.
      else if (!this.tried && (wish || !this.leftBroken))
        for (const e of action.errors) this.known.add(plain(e))
      // Some things only go wrong when the creator plays on. They may say something about it next.
      else if (!wish || wish.stage === 'asking')
        for (const e of this.strange(action.errors)) {
          const line = `The game has said this since your last change: ${e}`
          if (!this.news.includes(line)) this.news.push(line)
        }
    } else if (action.do === 'tape') {
      this.tape = action.tape
      this.pages = 0
      // The creator may have played on since they said it. What they see when the game goes is what the changed one has
      // to be held against.
      if (isPicture(action.picture)) this.before = action.picture
    } else if (action.do === 'stop') await this.stop()
    else if (action.do === 'say') {
      if (wish && wish.stage !== 'asking') return 'The agent is still at work.'
      if (!action.text.trim() && !action.pins.length) return 'Say what you want.'
      this.going = this.say(action, wish ?? (action.on ? goesOn(this.state) : undefined)).catch(e =>
        this.fail(e as Error),
      )
    } else {
      if (wish) return 'The agent is still at work.'
      return this.step(action.do, action.id)
    }
  }

  /** The errors that the game did not always have. */
  private strange(errors: string[]) {
    return errors
      .map(e => String(e).slice(0, 600))
      .filter(e => !this.known.has(plain(e)))
      .slice(0, 6)
  }
  /** Whether all that is still wrong with it was wrong before. */
  private fine({ open = [] }: Wish) {
    return !this.strange(open).length
  }
  /** What the last wish has left broken is not how the game always was. */
  private get leftBroken() {
    const last = this.state.wishes.at(-1)
    return !!last && !last.undone && (!this.fine(last) || last.stage === 'failed')
  }

  private step(way: 'undo' | 'redo', id: number): string | undefined {
    const wish = this.state.wishes.find(w => w.id === id)
    if (!wish || !(wish.changes.length || wish.finished) || wish.undone === (way === 'undo')) return
    // Of a wish that was finished, went on and came to nothing, only what came last.
    const half = way === 'undo' && wish.finished
    try {
      const later = this.state.wishes.filter(w => w.id > id && !w.undone).map(w => w.id)
      if (half) this.restore(wish)
      else this.history[way](id, later)
    } catch (e) {
      if (!(e instanceof Conflict)) throw e
      return `Not possible any more: ${e.paths.join(', ')} changed after this. Undo what came later first.`
    }
    const what = half ? wordsOf(wish) : wish.said[0]!.text
    if (!half) wish.undone = way === 'undo'
    this.news.push(
      `The creator has ${way === 'undo' ? 'taken back' : 'brought back'} what you had changed for this: "${what}"`,
    )
    this.reload()
    this.tried = half || way === 'redo'
    this.typesBefore = this.types()
    this.show()
  }

  private async stop() {
    const wish = current(this.state)
    if (!wish) return
    if (wish.stage === 'asking') return this.leave(wish)
    this.halt.abort()
    await this.options.agent.stop()
    this.loaded?.()
    await this.going
  }

  /** The wish is again what it was when the agent had finished it the last time. */
  private restore(wish: Wish): number {
    const { changes, moved } = this.history.back(wish.id)
    Object.assign(wish, { changes, stage: 'done', open: undefined, finished: undefined })
    return moved
  }

  /** What there is of a stopped change is taken back. It can still be brought back. If the wish was finished before, it
   *  is again what it was then. */
  private leave(wish: Wish) {
    wish.stage = 'stopped'
    wish.doing = undefined
    this.halt = new AbortController()
    let news = `The creator has dropped this: "${wordsOf(wish)}". Do nothing more for it.`
    try {
      let moved = 0
      if (wish.finished) {
        moved = this.restore(wish)
        wish.said.push({ by: 'agent', text: 'Stopped. It is as it was before you went on with it.' })
      } else if (wish.changes.length) {
        moved = this.history.undo(wish.id)
        wish.undone = true
      }
      if (moved) {
        news += ' What you had changed for it is taken back.'
        this.reload()
      }
    } catch (e) {
      if (!(e instanceof Conflict)) throw e
      wish.open = [`${e.paths.join(', ')} changed meanwhile, so nothing was taken back.`]
      news += ' What you had changed is still there.'
    }
    this.news.push(news)
    this.typesBefore = this.types()
    this.show()
  }

  /** Something broke off. What there is of the change stays, as the creator may want to go on with it. */
  private fail(e: Error) {
    const wish = this.state.wishes.at(-1)!
    wish.stage = 'failed'
    wish.doing = undefined
    wish.said.push({ by: 'agent', text: e.message })
    if (wish.changes.length || this.untried) this.reload()
    this.show()
  }

  /** `known`: the wish that this belongs to. Without one, it is a new one. */
  private async say(action: Extract<Action, { do: 'say' }>, known: Wish | undefined) {
    const { state } = this
    const { text, pins, pictures: all, pack } = action
    const pictures = all.filter(isPicture)
    this.before = isPicture(pack?.picture) ? pack.picture : undefined
    const said = { by: 'creator' as const, text, pictures: pictures.slice(0, 4) }
    const asked = known?.stage === 'asking'
    const finished = known?.stage === 'done' && this.fine(known)
    const left = !known && this.leftBroken
    const heard = !!known && this.heard.has(known.id)
    if (this.stopping) this.halt = new AbortController()
    if (!asked) this.tried = !!known
    // What broke off has to work in the game before it counts as finished, even if the agent has no more to do for it.
    if (!known) this.untried = false
    else if (asked ? !heard : !finished) this.untried = known.changes.length > 0
    const earlier = known && !heard ? [past(known)] : []
    if (known && !this.fine(known)) earlier.push(`This is still wrong with it:\n${known.open!.join('\n')}`)
    let wish = known
    if (wish) wish.said.push(said)
    else {
      wish = {
        id: (state.wishes.at(-1)?.id ?? 0) + 1,
        said: [said],
        stage: 'working',
        changes: [],
        undone: false,
      }
      state.wishes.push(wish)
    }
    wish.stage = 'working'
    wish.doing = 'Looking at the game'
    wish.marks = Math.max(wish.marks ?? 0, ...pins.map(p => Number(p.n) || 0))
    try {
      if (finished) {
        this.history.mark(wish.id)
        wish.finished = true
      }
      this.show()
      const others = this.others()
      // What the last wish has left wrong belongs to itself, and not to a new one.
      if (left || (others && (!known || finished))) this.typesBefore = this.types()
      // From here on the files are the agent's.
      await this.typesBefore
      if (this.stopping) throw new Stopped()
      await this.carry(wish, await this.message(wish, action, earlier), [
        ...(this.before ? [this.before] : []),
        ...pictures,
      ])
    } catch (e) {
      if (!(e instanceof Stopped)) throw e
      this.leave(wish)
    }
  }

  /** What the creator, or a program of theirs, has changed since the last look is no part of a wish. */
  private others(): boolean {
    const own = this.history.look()
    if (own.length) this.news.push(`The creator has changed files themselves: ${own.slice(0, 20).join(', ')}`)
    return own.length > 0
  }

  private async message(
    wish: Wish,
    { text, pins, pack }: Extract<Action, { do: 'say' }>,
    earlier: string[],
  ): Promise<string> {
    const { options } = this
    const models: string[] = []
    mkdirSync(options.work, { recursive: true })
    for (const [n, data] of Object.entries((options.models && pack?.models) || {})) {
      // The game's page has written this. A name from there must not lead anywhere else.
      if (!/^\d+$/.test(n) || !pins.some(p => String(p.n) === n)) continue
      const file = join(options.work, `wish-${wish.id}-mark-${n}.glb`)
      writeFileSync(file, Buffer.from(data, 'base64'))
      models.push(`The shape of what mark ${n} hit is here as a model: ${file}`)
    }
    const places = new Map<string, string | undefined>()
    for (const address of new Set(pins.flatMap(p => p.things.flatMap(t => t.made))))
      places.set(address, await options.source(address).catch(() => undefined))
    const lines = (made: string[]) => [...new Set(made.flatMap(a => places.get(a) ?? []))].slice(0, 4)
    return told(
      text,
      pins.map(p => mark(p, lines)),
      pack?.moment,
      [...this.news, ...earlier],
      models,
    )
  }

  private async carry(wish: Wish, message: string, pictures: string[]) {
    const { options, history } = this
    let [text, sent] = [message, pictures]
    // What the agent has not heard, as it could not be started or broke off, is told again.
    let news = this.news.length
    let looked = false
    let say = ''
    for (let mend = 0; ; ) {
      if (this.stopping) throw new Stopped()
      let answer: Answer
      try {
        answer = await options.agent.turn(
          { text, pictures: sent.map(p => p.slice(p.indexOf(',') + 1)) },
          doing => {
            wish.doing = doing
            this.show(false)
          },
        )
      } finally {
        const { changes, more } = history.keep(wish.id)
        wish.changes = changes
        this.untried ||= more
      }
      this.news.splice(0, news)
      news = 0
      this.heard.add(wish.id)
      if (this.stopping) throw new Stopped()
      wish.doing = undefined
      if (answer.outcome === 'ask') {
        wish.stage = 'asking'
        wish.wants = answer.wants
        wish.choices = answer.choices
        wish.said.push({ by: 'agent', text: answer.say })
        this.show()
        return
      }
      say = answer.say
      // The game that runs is the one that it leaves. If something is wrong with that and it changes nothing, it says
      // that this was there before.
      if (!this.untried) {
        for (const e of wish.open ?? []) this.known.add(plain(e))
        break
      }
      const { wrong, picture, ...way } = await this.attempt(wish)
      if (this.stopping) throw new Stopped()
      this.others()
      wish.open = wrong.length ? wrong : undefined
      if (wrong.length && mend < MENDS) {
        mend++
        wish.doing = 'Mending what did not work'
        text = `Something went wrong after your change:\n${wrong.join('\n')}\nFind the cause and mend it. If it was there before your change, say so and leave it.`
        sent = []
      } else if (!wrong.length && picture && this.before && !looked) {
        looked = true
        wish.doing = 'Looking at the result'
        text = look(way)
        sent = [this.before, picture]
      } else break
      wish.stage = 'working'
      this.show()
    }
    wish.stage = 'done'
    wish.said.push({ by: 'agent', text: say })
    if (this.fine(wish)) {
      history.unmark(wish.id)
      wish.finished = undefined
      this.typesBefore = this.types()
    }
    this.show()
  }

  /** Loads the changed game. Returns whatever is wrong now and was not before, and what it looks like. */
  private async attempt(
    wish: Wish,
  ): Promise<{ wrong: string[] } & Partial<Omit<Loaded, 'do' | 'load' | 'errors'>>> {
    const { root } = this.options
    const broken = await unreadable(root, wish.changes)
    if (broken.length || this.stopping) return { wrong: broken }
    wish.stage = 'trying'
    this.reload()
    const seen = new Promise<Loaded | undefined>(done => (this.loaded = done))
    this.show()
    // However long that takes. The creator may be somewhere else, and the game waits for them.
    const [loaded, before, now = []] = await Promise.all([seen, this.typesBefore, this.types()])
    this.loaded = undefined
    const { errors = [], picture, off, missed, words } = loaded ?? {}
    // Without anything to hold them against, those in the files that it has changed are its own.
    const own = now.filter(e => wish.changes.some(({ path }) => e.startsWith(`${path}(`)))
    const wrong = [...new Set([...this.strange(errors), ...(before ? added(before, now) : own).slice(0, 12)])]
    return { wrong, picture: isPicture(picture) ? picture : undefined, off, missed, words }
  }

  /** What is not finished is taken back, as if the creator had stopped it. */
  async close() {
    await this.stop()
    this.halt.abort()
    await this.options.agent.stop()
  }
}
