// Carries a wish from the creator's words to a game that has it: the agent works, the change is checked, the game is
// loaded again and looked at, and what went wrong goes back to the agent. However many rounds that takes, it is one wish.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Action, type State, type Tape, type Wish, current, goesOn } from '../messages.ts'
import { type Agent, Stopped } from './agent.ts'
import type { Answer } from './brief.ts'
import { look, mark, told } from './brief.ts'
import { added, types, unreadable } from './check.ts'
import { Conflict, History } from './history.ts'

/** So often the agent gets its own mistakes back. */
const MENDS = 2
/** So long, in milliseconds, for the game to be loaded and to play itself back to where it was. */
const LOADING = 600_000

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
const plain = (error: string) => error.replace(/https?:\/\/\S+|\d+/g, '')
const isPicture = (data: string | undefined): data is string =>
  /^data:image\/jpeg;base64,[\w+/=]+$/.test(data ?? '')

export class Desk {
  readonly state: State
  /** Played when the game is loaded next. */
  tape?: Tape
  private readonly options: DeskOptions
  private readonly history: History
  private news: string[] = []
  private readonly known = new Set<string>()
  /** The project's type errors before the next wish. */
  private typesBefore: Promise<string[] | undefined>
  private checking: Promise<unknown> = Promise.resolve()
  private halt = new AbortController()
  private loaded?: (l?: Loaded) => void
  private going?: Promise<void>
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
    if (broken) {
      if (working) broken.changes = this.history.keep(broken.id).changes
      broken.stage = 'stopped'
      broken.doing = undefined
      this.show()
    }
    this.typesBefore = this.types()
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

  /** `keep`: whether it is worth to be remembered. What the agent does right now is not. */
  private show(keep = true) {
    this.options.changed(this.state)
    if (!keep) return
    const wishes = this.state.wishes.map(w => ({ ...w, said: w.said.map(({ by, text }) => ({ by, text })) }))
    writeFileSync(join(this.options.home, 'wishes.json'), JSON.stringify(wishes))
  }

  async act(action: Action): Promise<string | undefined> {
    const wish = current(this.state)
    if (action.do === 'loaded') {
      if (action.load !== this.state.load) return
      if (this.loaded) this.loaded(action)
      else if (!wish && !this.leftBroken) for (const e of action.errors) this.known.add(plain(e))
    } else if (action.do === 'tape') {
      this.tape = action.tape
      // The creator may have played on since they said it. What they see when the game goes is what the changed one has
      // to be held against.
      if (isPicture(action.picture)) this.before = action.picture
    } else if (action.do === 'stop') await this.stop()
    else if (action.do === 'say') {
      if (wish && wish.stage !== 'asking') return 'The agent is still at work.'
      if (!action.text.trim() && !action.pins.length) return 'Say what you want.'
      this.going = this.say(action, wish ?? (action.on ? goesOn(this.state) : undefined))
    } else {
      if (wish) return 'The agent is still at work.'
      return this.step(action.do, action.id)
    }
  }

  /** What the last wish has left broken is not how the game always was. */
  private get leftBroken() {
    const last = this.state.wishes.at(-1)
    return !!last && !last.undone && (!!last.open || last.stage === 'failed')
  }

  private step(way: 'undo' | 'redo', id: number): string | undefined {
    const wish = this.state.wishes.find(w => w.id === id)
    if (!wish?.changes.length || wish.undone === (way === 'undo')) return
    try {
      this.history[way](id)
    } catch (e) {
      if (!(e instanceof Conflict)) throw e
      return `Not possible any more: ${e.paths.join(', ')} changed after this. Undo what came later first.`
    }
    wish.undone = way === 'undo'
    const last = wish.said.findLast(s => s.by === 'agent')?.text ?? ''
    this.news.push(`The creator has ${way === 'undo' ? 'taken back' : 'brought back'} this change: "${last}"`)
    this.state.load++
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

  /** What there is of a stopped change is taken back. It can still be brought back. */
  private leave(wish: Wish) {
    wish.stage = 'stopped'
    wish.doing = undefined
    this.halt = new AbortController()
    if (wish.changes.length) {
      try {
        this.history.undo(wish.id)
        wish.undone = true
        this.state.load++
      } catch (e) {
        if (!(e instanceof Conflict)) throw e
        wish.open = [`${e.paths.join(', ')} changed meanwhile, so nothing was taken back.`]
      }
      this.news.push(
        `The creator has stopped you. ${wish.undone ? 'What you had changed was taken back.' : 'Your change is still there.'}`,
      )
    }
    this.typesBefore = this.types()
    this.show()
  }

  /** `known`: the wish that this belongs to. Without one, it is a new one. */
  private async say(action: Extract<Action, { do: 'say' }>, known: Wish | undefined) {
    const { state } = this
    const { text, pins, pictures: all, pack } = action
    const pictures = all.filter(isPicture)
    this.before = isPicture(pack?.picture) ? pack.picture : undefined
    const said = { by: 'creator' as const, text, pictures: pictures.slice(0, 4) }
    if (this.others() && known?.stage !== 'asking') this.typesBefore = this.types()
    let wish = known
    if (wish) {
      wish.said.push(said)
      wish.open = undefined
    } else {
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
    this.show()
    try {
      // From here on the files are the agent's.
      await this.typesBefore
      if (this.stopping) throw new Stopped()
      await this.carry(wish, await this.message(wish, action), [
        ...(this.before ? [this.before] : []),
        ...pictures,
      ])
    } catch (e) {
      if (e instanceof Stopped) return this.leave(wish)
      wish.stage = 'failed'
      wish.doing = undefined
      wish.said.push({ by: 'agent', text: (e as Error).message })
      if (wish.changes.length) state.load++
      this.typesBefore = this.types()
      this.show()
    }
  }

  /** What the creator, or a program of theirs, has changed since the last look is no part of a wish. */
  private others(): boolean {
    const own = this.history.look()
    if (own.length) this.news.push(`The creator has changed files themselves: ${own.slice(0, 20).join(', ')}`)
    return own.length > 0
  }

  private async message(wish: Wish, { text, pins, pack }: Extract<Action, { do: 'say' }>): Promise<string> {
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
      this.news.splice(0),
      models,
    )
  }

  private async carry(wish: Wish, message: string, pictures: string[]) {
    const { options, history } = this
    let [text, sent] = [message, pictures]
    let looked = false
    let say = ''
    for (let mend = 0; ; ) {
      if (this.stopping) throw new Stopped()
      let more = false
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
        ;({ changes: wish.changes, more } = history.keep(wish.id))
      }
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
      // The game that runs is the one that it leaves.
      if (!more) break
      const { wrong, picture, off } = await this.attempt(wish)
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
        text = look(off)
        sent = [this.before, picture]
      } else break
      wish.stage = 'working'
      this.show()
    }
    wish.stage = 'done'
    wish.said.push({ by: 'agent', text: say })
    this.typesBefore = this.types()
    this.show()
  }

  /** Loads the changed game. Returns whatever is wrong now and was not before, and what it looks like. */
  private async attempt(wish: Wish): Promise<{ wrong: string[]; picture?: string; off?: number }> {
    const { root } = this.options
    const broken = await unreadable(root, wish.changes)
    if (broken.length || this.stopping) return { wrong: broken }
    wish.stage = 'trying'
    this.state.load++
    const seen = this.seen()
    this.show()
    const [loaded, before, now] = await Promise.all([seen, this.typesBefore, this.types()])
    const errors = loaded
      ? loaded.errors.map(e => String(e).slice(0, 600)).filter(e => !this.known.has(plain(e)))
      : ['The changed game did not come up within ten minutes.']
    const wrong = [
      ...new Set([...errors.slice(0, 6), ...(before && now ? added(before, now).slice(0, 12) : [])]),
    ]
    return { wrong, picture: isPicture(loaded?.picture) ? loaded.picture : undefined, off: loaded?.off }
  }

  /** The editor's page says how the game came up. Nothing if it doesn't, or if the wish is stopped. */
  private seen(): Promise<Loaded | undefined> {
    return new Promise(done => {
      const late = setTimeout(() => this.loaded?.(), LOADING)
      this.loaded = l => {
        clearTimeout(late)
        this.loaded = undefined
        done(l)
      }
    })
  }

  /** What is not finished is taken back, as if the creator had stopped it. */
  async close() {
    await this.stop()
    this.halt.abort()
    await this.options.agent.stop()
  }
}
