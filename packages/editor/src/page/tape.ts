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
  /** Runs a timer that is due about then, while something is waited for. */
  poll(by: number): void
  /** Runs a timer that is due by then and not on the tape: `soon` tells whether one that was set for so long is just
   *  ahead there. Returns whether there was one. */
  stray(by: number, soon: (wait: number) => boolean): boolean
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
/** A timer that is due rings by itself if the tape has none like it within so many milliseconds, and so many at once. */
const SOON = 250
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
  const until = async (done: () => boolean, patience: number) => {
    const life = () => game.life() + game.signs()[0]
    let last = life()
    let since = game.now()
    const from = since
    while (!done()) {
      if (game.now() - since > patience) return false
      await game.sleep(2)
      if (game.now() - from > 60) game.poll(time)
      if (life() !== last) {
        last = life()
        since = game.now()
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
  /** The same for one kind of thing: the more often it does not come, the less it is waited for. `gap`: how long it took
   *  the last time. A large model may take that long again without a sign of life. */
  const hopes = () => {
    let share = 1
    return async (done: () => boolean, gap = 0) => {
      const came = await hope(done, share * Math.max(SHORT, Math.min(2 * gap, PATIENCE)))
      if (!came) share /= 4
      return came
    }
  }
  /** Waits for one kind of sign. What was missing once is not expected again. */
  const watch = (now: () => number) => {
    let missing = 0
    const wait = hopes()
    return async (wanted: number, gap: number) => {
      if (!(await wait(() => now() + missing >= wanted, gap))) missing = wanted - now()
    }
  }
  const objects = watch(() => game.signs()[0])
  const chances = watch(() => game.signs()[1])
  const ears = watch(() => game.signs()[2])
  const timers = hopes()
  /** When a timer that was set for so long still rings on the tape. */
  const rings = new Map<number, number[]>()
  for (const s of steps) if (s[0] === 1) rings.get(s[3])?.push(s[1]) ?? rings.set(s[3], [s[1]])
  const strays = async () => {
    const soon = (wait: number) => {
      const left = rings.get(wait) ?? []
      while (left.length && left[0]! < time) left.shift()
      return left.length > 0 && left[0]! <= time + SOON
    }
    for (let n = 0; n < STRAYS && game.stray(time, soon); n++) await game.turn()
  }
  let next = 0
  let seen = 0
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
      seen = time
      await objects(wanted, gap)
      await chances(drawn, gap)
      await ears(heard, gap)
    }
    const ready = () => game.ready(step)
    if (step[0] === 0) {
      // What took long then may take as long again.
      if (!ready() && !(await until(ready, PATIENCE + 2 * (step[1] - (steps[i - 1]?.[1] ?? 0)))))
        return { through: i, missed }
    } else if (step[0] === 1) {
      if (!(await timers(ready))) continue
    } else if (!ready()) {
      if (step[0] !== 2 || !MEANT.test(step[3].type)) continue
      if (!(await hope(ready, SHORT))) {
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
    if (game.left() > 0) await hope(() => game.left() <= 0, Math.min(took, SHORT))
    if (game.now() - told > 100) {
      told = game.now()
      game.progress(i / steps.length)
    }
  }
  time = end?.time ?? time
  await strays()
  return { through: steps.length, missed }
}
