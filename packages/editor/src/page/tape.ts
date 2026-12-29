// Plays the same minutes again on a page that was just loaded, as fast as the computer can, so that the creator sees a
// change from where they were. What a game waits for, such as files and the graphics card, takes another time on every
// run. A tape therefore also holds signs of how far the game had come, and playing waits for them. A game may still come
// out somewhere else. That is measured and said, not hidden.
import type { Step, Tape } from '../messages.ts'

export interface Player {
  /** Does one step. */
  repeat(step: Step): void
  /** Whether what the step is done to is there. */
  ready(step: Step): boolean
  /** Whether the game's scripts have run. */
  begun(): boolean
  /** How many objects the game has put into scenes, how many random numbers it has drawn, and in how many places it
   *  listens for a hand. */
  signs(): [objects: number, chances: number, ears: number]
  /** How many looks at the clock are still to come in this step. */
  left(): number
  /** Goes up whenever something has been loaded. */
  life(): number
  /** Runs a timer that is due by then and not on the tape: `soon` tells whether one that was set for so long comes there
   *  when this one is due. `ahead`: how much later one may be due that was set at that time. Returns whether there was
   *  one. */
  stray(by: number, soon: (wait: number, due: number) => boolean, ahead?: (since: number) => number): boolean
  /** Whether every picture is drawn. */
  draw(on: boolean): void
  progress(part: number): void
  /** Lets everything else on the page have its turn. */
  turn(): Promise<void>
  sleep(ms: number): Promise<void>
  frame(): Promise<void>
  now(): number
}

/** So long without a sign of life, in milliseconds, and the game will not get there any more. */
const PATIENCE = 6000
/** The same for a sign that an edited game may not give at all, and how much of that there is for a whole tape. */
const SHORT = 1200
const VAIN = 9000
/** Nothing is waited for as if it took longer than this. */
const LONGEST = 30_000
/** No wait is longer than so many times its patience, whatever else is being loaded. */
const MOST = 10
/** A timer that is due rings by itself if the tape has none like it within so many milliseconds. It is less for one that
 *  rings often, as its next turn is not this one. */
const SOON = 50
const near = (wait: number) => Math.min(SOON, Math.max(20, wait / 2))
/** What a slow frame has held up rings within so many milliseconds after it. */
const BURST = 5
/** So many of them ring at once. */
const STRAYS = 10
/** What a hand does to a thing. Other events, such as leaving it, may be about something that is gone already. */
export const MEANT = /^(key|pointerdown|mousedown|click|touchstart|input|change)/
/** So many of the last steps are drawn: trails, shadows and mirrors need more than one picture. */
const DRAWN = 40

/** Returns how many steps it got through, and how often a hand reached for something that was not there. */
export async function playBack(
  { steps, signs, end }: Tape,
  game: Player,
): Promise<{ through: number; missed: number }> {
  let time = 0
  let missed = 0
  /** When a timer that was set for so long still rings on the tape. */
  const rings = new Map<number, number[]>()
  for (const s of steps) if (s[0] === 1) rings.get(s[3])?.push(s[1]) ?? rings.set(s[3], [s[1]])
  const soon = (wait: number, due = time) => {
    const [at = Infinity] = rings.get(wait) ?? []
    return at <= Math.max(time + BURST, due + near(wait))
  }
  /** `still`: the game asks for no frame, and so long it did nothing on the tape. It may ask again and again by a timer
   *  whether something is ready, and this time that takes more turns than there are on the tape. Or it counts down first.
   *  So its timers go on at the pace of a clock. If nothing comes for much longer than then, those of the tape do so,
   *  too, and the next one rings at once: it can only be that one that is waited for. */
  const until = async (done: () => boolean, patience: number, still?: number) => {
    const life = () => game.life() + game.signs()[0]
    const from = game.now()
    // What is set for later is no part of a page that still loads.
    const most = still !== undefined ? Infinity : game.begun() ? SOON : 0
    let last = life()
    let [since, rang] = [from, from]
    while (!done()) {
      const now = game.now()
      if (now - since > patience || now - from > MOST * patience) return false
      await game.sleep(2)
      if (life() !== last) {
        last = life()
        since = now
      }
      if (now - from < 60) continue
      const far = (then: number) => still !== undefined && now - then > still + PATIENCE / 2
      const ahead = far(rang) ? () => Infinity : (set: number) => Math.min(now - Math.max(from, set), most)
      if (game.stray(time, far(since) ? () => false : soon, ahead)) {
        rang = now
        // What a timer makes by itself is no sign that something comes.
        last = life()
      }
    }
    return true
  }
  let vain = VAIN
  /** Waits for something that may never come. */
  const hope = async (done: () => boolean, patience: number) => {
    if (done()) return true
    const from = game.now()
    const came = await until(done, Math.min(patience, vain))
    if (!came) vain -= game.now() - from
    return came
  }
  /** The same for one kind of thing: the more often it does not come, the less it is waited for, and soon not at all. */
  const hopes = () => {
    let share = 1
    return async (done: () => boolean, patience = SHORT) => {
      // Even the shortest wait in every frame is a long one for a whole tape.
      if (done() || share < 0.01) return done()
      const came = await hope(done, share * patience)
      if (!came) share /= 4
      return came
    }
  }
  /** Waits for one kind of sign. What was missing once is not expected again, unless it has come after all. `gap`: how
   *  long it took the last time. A large model may take that long again without a sign of life. */
  const watch = (now: () => number) => {
    let missing = 0
    let was = 0
    // What is gone from every frame says nothing about a model that comes late.
    const [often, late] = [hopes(), hopes()]
    return async (wanted: number, gap = 0) => {
      missing = Math.max(0, Math.min(missing, was - now()))
      was = wanted
      const patience = Math.max(SHORT, Math.min(2 * gap, PATIENCE))
      const wait = gap > SHORT ? late : often
      if (!(await wait(() => now() + missing >= wanted, patience))) missing = wanted - now()
    }
  }
  const objects = watch(() => game.signs()[0])
  const chances = watch(() => game.signs()[1])
  const ears = watch(() => game.signs()[2])
  const looks = hopes()
  /** Those that were set for so long. */
  const timers = new Map([...rings.keys()].map(wait => [wait, hopes()]))
  /** Where a hand reached for something that did not come. */
  const gone = new Set<string>()
  const strays = async () => {
    for (let n = 0; n < STRAYS && game.stray(time, soon); n++) await game.turn()
  }
  let next = 0
  /** When the last objects came, and when the game did something last or was told to. A mere move of the hand is
   *  nothing. */
  let [seen, did] = [0, 0]
  let told = game.now()
  game.draw(false)
  // Some games do nothing at all before the first click. That is on the tape.
  await until(game.begun, PATIENCE + 2 * (steps[1]?.[1] ?? 0))
  for (const [i, step] of steps.entries()) {
    if (step[0] === 3) continue
    time = step[1]
    await strays()
    while (signs[next] && signs[next]![0] < i) next++
    if (signs[next]?.[0] === i) {
      const [, wanted, drawn, heard] = signs[next]!
      const gap = time - seen
      if (wanted !== signs[next - 1]?.[1]) seen = time
      await objects(wanted, gap)
      await chances(drawn)
      await ears(heard)
    }
    const then = Math.min(time - did, LONGEST)
    if (step[0] !== 2 || MEANT.test(step[3].type)) did = time
    const ready = () => game.ready(step)
    if (step[0] === 0) {
      // What took long then may take as long again.
      if (!ready() && !(await until(ready, PATIENCE + 2 * then, then))) return { through: i, missed }
    } else if (step[0] === 1) {
      const came = await timers.get(step[3])!(ready)
      rings.get(step[3])!.shift()
      if (!came) continue
    } else if (!ready()) {
      if (step[0] !== 2 || !MEANT.test(step[3].type)) continue
      const { on } = step[3]
      if (gone.has(on) || !(await hope(ready, SHORT))) {
        gone.add(on)
        missed++
        continue
      }
    }
    const drawn = i >= steps.length - DRAWN
    if (drawn) game.draw(true)
    game.repeat(step)
    if (drawn && step[0] === 0) await game.frame()
    else await game.turn()
    // Whatever went on after the step took so long then.
    const took = 100 + 3 * ((step[2].at(-1) ?? step[1]) - step[1])
    await looks(() => game.left() <= 0, Math.min(took, SHORT))
    if (game.now() - told > 100) {
      told = game.now()
      game.progress(i / steps.length)
    }
  }
  time = end?.time ?? time
  await strays()
  return { through: steps.length, missed }
}
