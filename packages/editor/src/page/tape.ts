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
  /** How many objects the game has put into scenes, and how many random numbers it has drawn. */
  signs(): [objects: number, chances: number]
  /** How many looks at the clock are still to come in this step. */
  left(): number
  /** Goes up whenever something has been loaded. */
  life(): number
  /** Runs a timer that is due by then and not on the tape. */
  poll(by: number): void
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
const VAIN = 3000
/** What a hand does to a thing. Other events, such as leaving it, may be about something that is gone already. */
const MEANT = /^(key|pointerdown|mousedown|click|touchstart|input|change)/
/** So many of the last steps are drawn: trails, shadows and mirrors need more than one picture. */
const DRAWN = 40

/** Returns how many steps it got through, and how often a hand reached for something that was not there. */
export async function playBack(
  { steps, signs }: Tape,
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
  /** The same for one kind of thing: the more often it does not come, the less it is waited for. */
  const hopes = () => {
    let patience = SHORT
    return async (done: () => boolean) => {
      const came = await hope(done, patience)
      if (!came) patience /= 4
      return came
    }
  }
  /** Waits for one kind of sign. What was missing once is not expected again. */
  const watch = () => {
    let missing = 0
    const wait = hopes()
    return async (wanted: number, now: () => number) => {
      if (!(await wait(() => now() + missing >= wanted))) missing = wanted - now()
    }
  }
  const objects = watch()
  const chances = watch()
  const timers = hopes()
  let next = 0
  let told = game.now()
  game.draw(false)
  // Some games do nothing at all before the first click. That is on the tape.
  await until(game.begun, PATIENCE + 2 * (steps[1]?.[1] ?? 0))
  for (const [i, step] of steps.entries()) {
    if (step[0] === 3) continue
    time = step[1]
    while (signs[next] && signs[next]![0] < i) next++
    if (signs[next]?.[0] === i) {
      const [, wanted, drawn] = signs[next]!
      await objects(wanted, () => game.signs()[0])
      await chances(drawn, () => game.signs()[1])
    }
    const ready = () => game.ready(step)
    if (step[0] === 0) {
      // What took long then may take as long again.
      if (!ready() && !(await until(ready, PATIENCE + 2 * (step[1] - (steps[i - 1]?.[1] ?? 0)))))
        return { through: i, missed }
    } else if (step[0] === 1) {
      if (!(await timers(ready))) continue
    } else if (!ready()) {
      if (!MEANT.test(step[3]?.type ?? '')) continue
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
  return { through: steps.length, missed }
}
