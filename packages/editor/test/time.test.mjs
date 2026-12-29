import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playBack } from '../src/page/tape.ts'
import { Time, dateOf, randomFrom } from '../src/page/time.ts'

/** A browser whose clock only moves when the test says so. */
function browser() {
  let now = 0
  let ids = 0
  const frames = []
  const timers = new Map()
  const errors = []
  const to = ms => {
    for (;;) {
      const [id, due] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? []
      if (!due || due.at > ms) break
      timers.delete(id)
      now = Math.max(now, due.at)
      due.run()
    }
    now = ms
    for (const f of frames.splice(0)) f(ms)
  }
  return {
    errors,
    /** Time goes on, one frame of the screen after the other. */
    pass(ms) {
      for (const end = now + ms; now < end; ) to(Math.min(end, now + 16))
    },
    host: {
      now: () => (now += 0.1),
      epoch: 1_000_000,
      frame: f => frames.push(f),
      after(run, ms) {
        timers.set(++ids, { at: now + ms, run })
        return ids
      },
      cancel: id => timers.delete(id),
      report: e => errors.push(e),
    },
  }
}

/** A small game: it moves by its clock, throws dice, and a timer and a key change its speed. */
function game(time, chance) {
  const seen = []
  let speed = 1
  let x = 0
  let last = time.now()
  time.setTimer(true)(() => seen.push(['timer', (speed += chance())]), 50)
  const loop = at => {
    const now = time.now()
    x += (now - last) * speed
    last = now
    seen.push(['frame', at, x])
    time.requestFrame(loop)
  }
  time.requestFrame(loop)
  return { seen, key: () => seen.push(['key', (speed += 10), time.now()]) }
}

test('a held game stands still and goes on without a leap', () => {
  const b = browser()
  const time = new Time(b.host)
  const { seen } = game(time, () => 0)
  b.pass(200)
  time.hold()
  const [at, count] = [time.now(), seen.length]
  let looked = 0
  time.whileHeld = () => looked++
  b.pass(5000)
  assert.equal(time.now(), at)
  assert.equal(seen.length, count)
  assert.ok(looked > 100, 'the screen goes on for the one who looks around')
  time.go()
  b.pass(16)
  assert.ok(time.now() - at < 40, `the clock leapt by ${time.now() - at} ms`)
  assert.ok(seen.length > count)
})

test('a game that never looks at a clock goes on at once, too', () => {
  const b = browser()
  const time = new Time(b.host)
  const steps = []
  let last
  const loop = at => {
    steps.push(at - (last ?? at))
    last = at
    time.requestFrame(loop)
  }
  time.requestFrame(loop)
  b.pass(2000)
  time.hold()
  assert.ok(Math.abs(time.now() - 2000) < 40, `it was played for ${time.now()} ms`)
  b.pass(5000)
  const played = steps.length
  time.go()
  b.pass(100)
  const after = steps.slice(played)
  assert.ok(after.length > 4 && after.slice(1, -1).every(dt => dt > 10 && dt < 40), after.join(' '))
})

test('one more frame of a held game moves nothing and is on the tape', () => {
  const b = browser()
  const time = new Time(b.host)
  const { seen } = game(time, () => 0)
  b.pass(200)
  const [at, x, steps] = [time.last, seen.at(-1)[2], time.steps.length]
  // Between the game's last frame and the pause.
  for (let i = 0; i < 90; i++) b.host.now()
  time.hold()
  for (let i = 0; i < 100; i++) time.still()
  assert.ok(seen.at(-1)[2] - x < 0.2, `it went ${seen.at(-1)[2] - x} further`)
  assert.ok(time.now() - at < 0.2)
  assert.equal(time.steps.length, steps + 100, 'the same frames come again')
  assert.ok(time.idle)
  const count = seen.length
  time.go()
  b.pass(16)
  assert.ok(seen.length > count, 'the game goes on')
})

test('a tape brings the same game to the same moment', async () => {
  const b = browser()
  const time = new Time(b.host)
  const first = game(time, randomFrom(7))
  for (let i = 0; i < 20; i++) {
    b.pass(37)
    if (i % 5 === 4) {
      time.heard({ type: 'keydown', kind: 'KeyboardEvent', on: '', init: {} })
      first.key()
    }
  }
  time.hold()

  const later = browser()
  later.pass(12_345)
  const again = new Time(later.host)
  again.begin(time.steps[0])
  const second = game(again, randomFrom(7))
  const tape = { seed: 7, epoch: 0, store: [{}, {}], steps: time.steps, signs: [] }
  const steps = await playBack(tape, {
    repeat: step => again.repeat(step, second.key),
    ready: () => true,
    begun: () => again.waiting || again.rings(),
    stray: again.stray.bind(again),
    signs: () => [0, 0, 0],
    left: () => again.left,
    life: () => 0,
    poll() {},
    draw() {},
    progress() {},
    turn: async () => {},
    sleep: async () => {},
    frame: async () => {},
    now: () => 0,
  })
  again.end(time.now())
  assert.deepEqual(steps, { through: time.steps.length, missed: 0 })
  // Before the tape, the clock stands at zero.
  const round = list => list.map(e => e.map(v => (typeof v === 'number' ? Math.round(v) : v)))
  assert.deepEqual(round(second.seen), round(first.seen))
  assert.equal(again.now(), time.now())
})

test('a tape says when what was clicked is not there any more', async () => {
  const done = []
  const click = on => [2, 10, [], { type: 'click', kind: 'MouseEvent', on, init: {} }]
  let clock = 0
  const { missed, through } = await playBack(
    {
      seed: 1,
      epoch: 0,
      store: [{}, {}],
      steps: [[3, 0, []], click('#here'), click('#gone'), [1, 20, []]],
      signs: [],
    },
    {
      repeat: step => done.push(step[3]?.on ?? step[0]),
      ready: ([kind, , , event]) => kind !== 1 && event?.on !== '#gone',
      ...{
        begun: () => true,
        signs: () => [0, 0, 0],
        stray: () => false,
        left: () => 0,
        life: () => 0,
        now: () => (clock += 50),
      },
      ...{
        poll() {},
        draw() {},
        progress() {},
        turn: async () => {},
        sleep: async () => {},
        frame: async () => {},
      },
    },
  )
  assert.deepEqual([done, through, missed], [['#here'], 4, 1])
})

test('a game that waits for its first click gets it', async () => {
  const done = []
  let clock = 0
  const nothing = async () => {}
  const { through } = await playBack(
    {
      steps: [
        [3, 0, []],
        [2, 10, [], { type: 'click', kind: 'MouseEvent', on: '#start', init: {} }],
        [0, 20, []],
      ],
      signs: [],
    },
    {
      repeat: step => done.push(step[0]),
      ready: ([kind]) => kind === 2 || done.length > 0,
      ...{
        begun: () => false,
        signs: () => [0, 0, 0],
        stray: () => false,
        left: () => 0,
        life: () => 0,
        now: () => (clock += 50),
      },
      ...{ poll() {}, draw() {}, progress() {}, turn: nothing, sleep: nothing, frame: nothing },
    },
  )
  assert.deepEqual([done, through], [[2, 0], 3])
})

/** Plays a tape for a game whose clock only this moves. */
const replay = (tape, game) => {
  let clock = 0
  const nothing = async () => {}
  return playBack(tape, {
    ...{ begun: () => true, ready: () => true, repeat() {}, stray: () => false, signs: () => [0, 0, 0] },
    ...{ left: () => 0, life: () => 0, now: () => (clock += 50) },
    ...{ poll() {}, draw() {}, progress() {}, turn: nothing, sleep: nothing, frame: nothing },
    ...game,
  })
}

test('a timer of a tape is known by how long it was set for', async () => {
  const b = browser()
  const run = (time, seen, more) => {
    if (more) time.setTimer(false)(() => seen.push('new'), 30)
    time.setTimer(false)(() => seen.push('late'), 50)
    time.setTimer(false)(() => seen.push('later'), 70)
  }
  const time = new Time(b.host)
  const first = []
  run(time, first)
  b.pass(100)
  time.hold()
  assert.deepEqual(first, ['late', 'later'])
  assert.deepEqual(
    time.steps.filter(s => s[0] === 1).map(s => s[3]),
    [50, 70],
  )
  const again = new Time(browser().host)
  again.begin(time.steps[0])
  const second = []
  run(again, second, true)
  await replay(
    { steps: time.steps, signs: [] },
    {
      repeat: step => again.repeat(step, () => {}),
      ready: ([, at, , wait]) => again.rings(at, wait),
      stray: again.stray.bind(again),
    },
  )
  // One that the edited game has brought along rings, too, and in no other one's place.
  assert.deepEqual(second, ['new', 'late', 'later'])
})

test('a timer that is a moment early is left to the tape', async () => {
  const asked = []
  const steps = [
    [3, 0, []],
    [0, 100, []],
    [1, 200, [], 90],
    [0, 900, []],
  ]
  await replay({ steps, signs: [] }, { stray: (by, soon) => asked.push([by, soon(90), soon(40)]) < 0 })
  assert.deepEqual(asked, [
    [100, true, false],
    [200, true, false],
    [900, false, false],
    [900, false, false],
  ])
})

test('a hand waits until the game listens for it', async () => {
  let ears = 0
  let polls = 0
  const done = []
  const click = [2, 100, [], { type: 'click', kind: 'MouseEvent', on: 'window', init: {} }]
  await replay(
    {
      steps: [[3, 0, []], click],
      signs: [[1, 0, 0, 2]],
    },
    {
      signs: () => [0, 0, ears],
      poll: () => ++polls > 3 && (ears = 2),
      repeat: () => done.push(ears),
    },
  )
  assert.deepEqual(done, [2])
})

test('one more picture of a game that waits for no frame is none, and moves no clock', () => {
  const b = browser()
  const time = new Time(b.host)
  time.now()
  time.hold()
  const [at, steps] = [time.now(), time.steps.length]
  time.still()
  assert.deepEqual([time.now(), time.steps.length], [at, steps])
})

test('what the page hears while it loads does not end its start', () => {
  const b = browser()
  const time = new Time(b.host)
  time.loading = () => true
  time.now()
  time.heard({ type: 'pointermove', kind: 'PointerEvent', on: 'window', init: {} })
  time.now()
  time.now()
  assert.deepEqual(
    time.steps.map(s => [s[0], s[2].length]),
    [
      [3, 3],
      [2, 0],
    ],
  )
})

test('nothing rings where no timer is set', () => {
  const time = new Time(browser().host)
  assert.equal(time.rings(), false)
  time.setTimer(false)(() => {}, 5)
  assert.equal(time.rings(), true)
})

test('an error in one callback of the game stops no other', () => {
  const b = browser()
  const time = new Time(b.host)
  let ran = 0
  time.requestFrame(() => {
    throw Error('the game’s own')
  })
  time.requestFrame(() => ran++)
  b.pass(20)
  assert.equal(ran, 1)
  assert.equal(b.errors[0].message, 'the game’s own')
})

test('a cancelled frame, timer or interval does not run', () => {
  const b = browser()
  const time = new Time(b.host)
  let ran = 0
  const second = () => ran++
  let id = 0
  time.requestFrame(() => time.cancelFrame(id))
  id = time.requestFrame(second)
  time.clearTimer(time.setTimer(false)(second, 5))
  const every = time.setTimer(true)(() => (ran += 10) === 30 && time.clearTimer(every), 20)
  b.pass(200)
  assert.equal(ran, 30)
})

test('Date follows the clock of the game and is a Date in every other way', () => {
  let now = 1000
  const Mine = dateOf(Date, () => now)
  assert.equal(Mine.now(), 1000)
  assert.equal(new Mine().getTime(), 1000)
  now = 2500.7
  assert.equal(Mine.now(), 2500)
  assert.equal(new Mine(5).getTime(), 5)
  assert.ok(new Mine() instanceof Date)
  assert.equal(Mine.UTC(2020, 0), Date.UTC(2020, 0))
})

test('the same seed gives the same numbers, spread over 0 to 1', () => {
  const [a, b, other] = [randomFrom(42), randomFrom(42), randomFrom(43)]
  const list = Array.from({ length: 5000 }, a)
  assert.deepEqual(list, Array.from({ length: 5000 }, b))
  assert.notEqual(list[0], other())
  assert.ok(list.every(v => v >= 0 && v < 1))
  assert.ok(Math.abs(list.reduce((s, v) => s + v) / list.length - 0.5) < 0.02)
})
