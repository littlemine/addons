import assert from 'node:assert/strict'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Stopped } from '../src/host/agent.ts'
import { Desk } from '../src/host/desk.ts'
import { edit } from '../src/host/edit.ts'

const picture = n => `data:image/jpeg;base64,${Buffer.from(String(n)).toString('base64')}`

/** A desk with a game of one file, an agent that does what `turns` say, and a page that loads the game. `result` says
 *  what that page tells of a load, or nothing if it does not. `at`: the folders of an earlier desk. */
function setup(t, turns, result = () => ({ errors: [] }), at) {
  const root = at?.root ?? mkdtempSync(join(tmpdir(), 'editor-desk-'))
  const home = at?.home ?? mkdtempSync(join(tmpdir(), 'editor-home-'))
  let desk
  t.after(async () => {
    await desk?.close()
    for (const d of [root, home]) rmSync(d, { recursive: true, force: true })
  })
  const file = join(root, 'game.js')
  if (!at) writeFileSync(file, 'let size = 1\n')
  const heard = []
  const seen = []
  let end
  const agent = {
    turn({ text, pictures }) {
      heard.push(text)
      seen.push(pictures.map(p => Buffer.from(p, 'base64').toString()))
      const turn = turns.shift()
      return new Promise((done, fail) => {
        end = fail
        const answer = turn({ write: s => writeFileSync(file, s), read: () => readFileSync(file, 'utf8') })
        if (answer) done(answer)
      })
    },
    stop: async () => end?.(new Stopped()),
  }
  let load = 0
  desk = new Desk({
    ...{
      root,
      home,
      work: join(home, 'work'),
      game: '',
      name: 'game',
      agentName: 'test',
      models: true,
      agent,
    },
    source: async a => a,
    changed(state) {
      if (state.load === load) return
      load = state.load
      desk.tapeForPage()
      const told = result(load)
      if (told) queueMicrotask(() => desk.act({ do: 'loaded', load, ...told }))
    },
  })
  const say = (text, more) => desk.act({ do: 'say', text, pins: [], pictures: [], ...more })
  const until = async stage => {
    while (desk.state.wishes.at(-1)?.stage !== stage) await new Promise(done => setTimeout(done, 2))
    return desk.state.wishes.at(-1)
  }
  /** The agent has heard so many turns. */
  const turned = async n => {
    while (heard.length < n) await new Promise(done => setTimeout(done, 2))
  }
  const files = { read: () => readFileSync(file, 'utf8'), write: s => writeFileSync(file, s) }
  return { desk, heard, seen, say, until, turned, root, home, ...files }
}
const done = say => ({ outcome: 'done', say })
/** A turn that writes a text into the game's file, or one made from the old text. */
const change =
  (text, answer) =>
  ({ read, write }) => {
    write(typeof text === 'function' ? text(read()) : text)
    return answer
  }

test('several rounds between the creator and the agent are one wish, and one step back', async t => {
  const { desk, heard, say, until, read } = setup(t, [
    change('let size = 2\n', { outcome: 'ask', say: 'Where to?', wants: 'place' }),
    change('let size = 2, x = 7\n', done('It is there now.')),
  ])
  await say('Move it.')
  const asked = await until('asking')
  assert.equal(asked.wants, 'place')
  await say('Here.')
  const wish = await until('done')
  assert.equal(desk.state.wishes.length, 1)
  assert.deepEqual(
    wish.said.map(s => s.text),
    ['Move it.', 'Where to?', 'Here.', 'It is there now.'],
  )
  assert.equal(read(), 'let size = 2, x = 7\n')
  await desk.act({ do: 'undo', id: wish.id })
  assert.equal(read(), 'let size = 1\n')
  await desk.act({ do: 'redo', id: wish.id })
  assert.equal(read(), 'let size = 2, x = 7\n')
  assert.equal(heard.length, 2)
})

test('what goes wrong in the changed game goes back to the agent within the same wish', async t => {
  const { desk, heard, say, until } = setup(
    t,
    [
      change('let size = = 2\n', done('Done.')),
      change('let size = nothing\n', done('Done.')),
      change('let size = 3\n', done('Three times as big.')),
    ],
    load => ({ errors: load === 1 ? ['nothing is not defined'] : [] }),
  )
  await say('Bigger.')
  const wish = await until('done')
  assert.match(heard[1], /game\.js:1: /)
  assert.match(heard[2], /nothing is not defined/)
  assert.equal(wish.open, undefined)
  assert.equal(desk.state.wishes.length, 1)
  assert.equal(wish.said.length, 2, 'the creator hears of the one result')
})

test('an error that the game had before is not the agent’s', async t => {
  const { desk, heard, say, until } = setup(t, [change('let size = 2\n', done('Done.'))], () => ({
    errors: ['old trouble at http://127.0.0.1:5271/game.js?t=12:12:3'],
  }))
  await desk.act({ do: 'loaded', load: 0, errors: ['old trouble at http://127.0.0.1:5271/game.js:9:3'] })
  await say('Bigger.')
  assert.equal((await until('done')).open, undefined)
  assert.equal(heard.length, 1)
})

test('a stopped wish leaves nothing behind and can be brought back', async t => {
  const { desk, say, until, turned, read } = setup(t, [({ write }) => void write('let size = 5\n')])
  await say('Bigger.')
  await turned(1)
  assert.equal(await say('And red.'), 'The agent is still at work.')
  await desk.act({ do: 'stop' })
  const wish = await until('stopped')
  assert.equal(read(), 'let size = 1\n')
  await desk.act({ do: 'redo', id: wish.id })
  assert.equal(read(), 'let size = 5\n')
})

test('the creator’s own work is no part of a wish, and undo does not write over it', async t => {
  const { desk, heard, say, until, read, write } = setup(t, [change(old => `${old}let red\n`, done('Red.'))])
  write('let size = 1 // mine\n')
  await say('Red.')
  const wish = await until('done')
  assert.match(heard[0], /changed files themselves: game\.js/)
  write('let size = 1 // mine\nlet red // too\n')
  assert.match(await desk.act({ do: 'undo', id: wish.id }), /game\.js changed after this/)
  write('let size = 1 // mine\nlet red\n')
  assert.equal(await desk.act({ do: 'undo', id: wish.id }), undefined)
  assert.equal(read(), 'let size = 1 // mine\n')
})

test('an agent that breaks off says so, and what it did can be taken back', async t => {
  const { desk, say, until, read } = setup(t, [
    ({ write }) => {
      write('let size = 9\n')
      throw Error('You have hit your limit.')
    },
  ])
  await say('Bigger.')
  const wish = await until('failed')
  assert.equal(wish.said.at(-1).text, 'You have hit your limit.')
  await desk.act({ do: 'undo', id: wish.id })
  assert.equal(read(), 'let size = 1\n')
})

test('what the creator changes while they are asked stays theirs', async t => {
  const { desk, say, until, read, write } = setup(t, [
    change('let size = 2\n', { outcome: 'ask', say: 'Which red?', wants: 'words' }),
    change(old => `${old}let red\n`, done('Red.')),
  ])
  await say('Bigger and red.')
  await until('asking')
  write('let size = 2 // mine\n')
  await say('Dark.')
  const wish = await until('done')
  assert.match(await desk.act({ do: 'undo', id: wish.id }), /game\.js changed after this/)
  assert.equal(read(), 'let size = 2 // mine\nlet red\n')
})

test('the agent sees what came of it, and may go over it once', async t => {
  const { heard, seen, say, until, read } = setup(
    t,
    [change('let size = 20\n', done('Twenty times.')), change('let size = 2\n', done('Twice as big.'))],
    load => ({ errors: [], picture: picture(`after ${load}`) }),
  )
  await say('Bigger.', { pack: { picture: picture('before'), models: {} } })
  const wish = await until('done')
  assert.deepEqual(seen, [['before'], ['before', 'after 1']])
  assert.equal(heard.length, 2)
  assert.equal(wish.said.at(-1).text, 'Twice as big.')
  assert.equal(read(), 'let size = 2\n')
})

test('what the agent mends after its look is loaded and checked like everything else', async t => {
  const pack = { moment: undefined, picture: picture('before'), models: {} }
  const loads = []
  const turns = [
    change('let size = 2\n', done('Bigger.')),
    change('let size = \n', done('Bigger still.')),
    change('let size = 3\n', done('Three times as big.')),
  ]
  const { heard, say, until, read } = setup(t, turns, load => {
    loads.push(load)
    return { errors: [], picture: picture('after') }
  })
  await say('Bigger.', { pack })
  const wish = await until('done')
  assert.match(heard[1], /The first picture is from before/)
  assert.match(heard[2], /Something went wrong/)
  assert.deepEqual(
    [loads, read(), wish.open],
    [[1, 2], 'let size = 3\n', undefined],
    'the broken one never got to the game',
  )
})

test('the agent hears when the changed game stands somewhere else', async t => {
  const pack = { moment: undefined, picture: picture('before'), models: {} }
  const turns = [change('let size = 2\n', done('Bigger.')), () => done('Bigger.')]
  const { heard, say, until } = setup(t, turns, () => ({ errors: [], off: 99, picture: picture('after') }))
  await say('Bigger.', { pack })
  await until('done')
  assert.match(heard[1], /stands 99\.0 away/)
})

test('what the creator does while the game is tried stays theirs', async t => {
  const { desk, root, say, until, read } = setup(
    t,
    [change('let size = 2\n', done('Bigger.'))],
    () => undefined,
  )
  await say('Bigger.')
  await until('trying')
  writeFileSync(join(root, 'mine.js'), 'let mine\n')
  await desk.act({ do: 'stop' })
  assert.deepEqual([read(), readFileSync(join(root, 'mine.js'), 'utf8')], ['let size = 1\n', 'let mine\n'])
})

test('a wish that is stopped while the game is tried is not finished by a late answer', async t => {
  const { desk, say, until, read } = setup(t, [change('let size = 2\n', done('Done.'))], () => undefined)
  await say('Bigger.')
  await until('trying')
  await desk.act({ do: 'loaded', load: 0, errors: [] })
  assert.equal(desk.state.wishes[0].stage, 'trying', 'an earlier game says nothing about this one')
  await desk.act({ do: 'stop' })
  await desk.act({ do: 'loaded', load: 1, errors: [] })
  assert.equal((await until('stopped')).undone, true)
  assert.equal(read(), 'let size = 1\n')
})

test('a wish outlives the end of the editor', async t => {
  const first = setup(t, [({ write }) => void write('let size = 5\n')])
  await first.say('Bigger.')
  await first.turned(1)
  // The process is gone in the middle of the wish.
  const { desk } = setup(t, [], undefined, first)
  const [wish] = desk.state.wishes
  assert.deepEqual([wish.stage, wish.undone, wish.changes.map(c => c.path)], ['failed', false, ['game.js']])
  assert.equal(wish.said.at(-1).text, 'The editor ended in the middle of this.')
  await desk.act({ do: 'undo', id: wish.id })
  assert.equal(first.read(), 'let size = 1\n')
})

test('an agent that did not hear the beginning of a wish is told it', async t => {
  const first = setup(t, [change('let size = 5\n', done('Bigger.'))])
  await first.say('Bigger.')
  await first.until('done')
  const { desk, heard, say, until } = setup(
    t,
    [change('let size = 6\n', done('Bigger still.')), () => done('Yes.')],
    undefined,
    first,
  )
  await say('More.', { on: true })
  await until('done')
  assert.match(
    heard[0],
    /in game\.js\. [\s\S]*The creator: Bigger\.\nYou: Bigger\.\n[\s\S]*The creator says: More\./,
  )
  await say('Really?', { on: true })
  await until('done')
  assert.doesNotMatch(heard[1], /goes on with/)
  assert.equal(desk.state.wishes.length, 1)
})

test('what the creator does after the end of the editor is not taken for the agent’s', async t => {
  const turn = change('let size = 5\n', { outcome: 'ask', say: 'Where?', wants: 'place', choices: [] })
  const first = setup(t, [turn])
  await first.say('Bigger.')
  await first.until('asking')
  first.write('let size = 5\nlet mine\n')
  const { desk } = setup(t, [], undefined, first)
  await desk.act({ do: 'stop' })
  assert.match(desk.state.wishes[0].open[0], /game\.js changed meanwhile/)
  assert.equal(first.read(), 'let size = 5\nlet mine\n')
})

test('a question outlives the end of the editor', async t => {
  const first = setup(t, [
    change('let size = 5\n', { outcome: 'ask', say: 'Where?', wants: 'place', choices: [] }),
  ])
  await first.say('Bigger, and over there.')
  await first.until('asking')
  const { desk, heard, say, until } = setup(
    t,
    [change('let size = 5, x = 7\n', done('It is there.'))],
    undefined,
    first,
  )
  assert.equal(desk.state.wishes[0].wants, 'place')
  await say('Here.')
  await until('done')
  assert.match(heard[0], /You: Where\?\n[\s\S]*The creator says: Here\.$/)
  await desk.act({ do: 'undo', id: 1 })
  assert.equal(first.read(), 'let size = 1\n')
})

test('what somebody does days after the editor broke off is theirs', async t => {
  const first = setup(t, [({ write }) => void write('let size = 5\n')])
  await first.say('Bigger.')
  await first.turned(1)
  // As if this process had been killed two days ago, and the game had been worked on since.
  const home = mkdtempSync(join(tmpdir(), 'editor-home-'))
  cpSync(first.home, home, { recursive: true })
  const then = new Date(Date.now() - 2 * 24 * 3600e3)
  utimesSync(join(home, 'wishes.json'), then, then)
  writeFileSync(join(first.root, 'boss.js'), 'let boss\n')
  const { desk } = setup(t, [], undefined, { root: first.root, home })
  assert.deepEqual(desk.state.wishes[0].changes, [])
  assert.equal(desk.state.wishes[0].stage, 'failed')
})

test('one game is open in one editor', async t => {
  const root = mkdtempSync(join(tmpdir(), 'editor-desk-'))
  const home = mkdtempSync(join(tmpdir(), 'editor-home-'))
  t.after(() => [root, home].forEach(d => rmSync(d, { recursive: true, force: true })))
  writeFileSync(join(root, 'index.html'), '<p>A game')
  const options = {
    target: root,
    home,
    port: 5490,
    setup: { agent: 'claude', programs: [] },
    agent: { turn: async () => done(''), stop: async () => {} },
  }
  const first = await edit(options)
  try {
    await assert.rejects(edit(options), /open in another editor/)
    // Another process has it.
    writeFileSync(join(home, 'open'), String(process.ppid))
    await assert.rejects(edit(options), /open in another editor/)
  } finally {
    await first.close()
  }
  // That process has ended without a word.
  writeFileSync(join(home, 'open'), '999999')
  await (await edit(options)).close()
})

test('the creator goes on with a finished wish, and it is still one step back', async t => {
  const { desk, say, until, read } = setup(t, [
    change('let size = 2\n', done('Bigger.')),
    change('let size = 3\n', done('Bigger still.')),
    change('let size = 3, red\n', done('Red.')),
  ])
  await say('Bigger.')
  await until('done')
  await say('More.', { on: true })
  const wish = await until('done')
  assert.deepEqual([desk.state.wishes.length, wish.said.length, read()], [1, 4, 'let size = 3\n'])
  await say('Red.')
  await until('done')
  await desk.act({ do: 'undo', id: 2 })
  assert.equal(read(), 'let size = 3\n', 'without that word it is a wish of its own')
  await desk.act({ do: 'undo', id: 1 })
  assert.equal(read(), 'let size = 1\n')
  assert.equal(await say('More.', { on: true }), undefined)
  await until('failed').catch(() => {})
  assert.equal(desk.state.wishes.length, 3, 'nobody goes on with what is taken back')
})

test('what comes to nothing does not cost what was finished before', async t => {
  const { desk, heard, say, until, turned, read } = setup(t, [
    change('let size = 2\n', done('Bigger.')),
    ({ write }) => void write('let size = = half\n'),
    ({ write }) => {
      write('let size = = again\n')
      throw Error('You have hit your limit.')
    },
    () => done('Yes.'),
  ])
  await say('Bigger.')
  await until('done')
  await say('A bit more.', { on: true })
  await turned(2)
  await desk.act({ do: 'stop' })
  const [wish] = desk.state.wishes
  assert.deepEqual([wish.stage, wish.undone, read()], ['done', false, 'let size = 2\n'])
  await say('And now?', { on: true })
  await until('failed')
  assert.match(heard[2], /dropped this: "A bit more\."/)
  assert.equal(read(), 'let size = = again\n', 'they may go on where the agent broke off')
  await desk.act({ do: 'undo', id: 1 })
  assert.deepEqual([wish.stage, wish.undone, read()], ['done', false, 'let size = 2\n'])
  await desk.act({ do: 'undo', id: 1 })
  assert.deepEqual([wish.undone, read()], [true, 'let size = 1\n'])
  await desk.act({ do: 'redo', id: 1 })
  assert.equal(read(), 'let size = 2\n')
})

test('the agent hears that its question is dropped', async t => {
  const { desk, heard, say, until } = setup(t, [
    () => ({ outcome: 'ask', say: 'Where should the tree stand?', wants: 'place' }),
    () => done('Darker.'),
  ])
  await say('Plant a tree.')
  await until('asking')
  await desk.act({ do: 'stop' })
  assert.equal(desk.state.load, 0, 'nothing has changed, so nothing is loaded')
  await say('Make the sky darker.')
  await until('done')
  assert.match(heard[1], /dropped this: "Plant a tree\."[\s\S]*The creator says: Make the sky darker\.$/)
})

test('what was changed along with a question is tried, too', async t => {
  const { desk, heard, say, until } = setup(t, [
    change('let size = = 2\n', { outcome: 'ask', say: 'Is that enough?', wants: 'choice', choices: ['Yes'] }),
    () => done('It is twice as big.'),
    change('let size = 2\n', done('It is twice as big.')),
  ])
  await say('Bigger.')
  await until('asking')
  await say('Yes')
  assert.equal((await until('done')).open, undefined)
  assert.match(heard[2], /game\.js:1: /)
  assert.equal(desk.state.load, 1)
})

test('an old error that nobody had seen yet is laid to the agent only once', async t => {
  const { heard, say, until } = setup(
    t,
    [
      change('let size = 2\n', done('Bigger.')),
      () => done('That was there before.'),
      change('let size = 3\n', done('Bigger still.')),
    ],
    () => ({ errors: ['no such sound: 7'] }),
  )
  await say('Bigger.')
  assert.deepEqual((await until('done')).open, ['no such sound: 7'])
  await say('Bigger still.')
  assert.equal((await until('done')).open, undefined)
  assert.equal(heard.length, 3)
})

test('what a failed wish leaves broken is not how the game always was', async t => {
  const wrong = () => ({ errors: ['size is not defined'] })
  const { desk, heard, say, until } = setup(
    t,
    [
      ({ write }) => {
        write('size = 9\n')
        throw Error('You have hit your limit.')
      },
      change('size = 8\n', done('Bigger.')),
      change('let size = 8\n', done('Bigger.')),
    ],
    load => (load < 3 ? wrong() : { errors: [] }),
  )
  await say('Bigger.')
  await until('failed')
  await new Promise(done => setTimeout(done, 5))
  await say('Again.', { on: true })
  const wish = await until('done')
  assert.match(heard[2], /size is not defined/)
  assert.deepEqual([wish.open, desk.state.wishes.length], [undefined, 1])
})

test('new type errors are told apart from old ones, also from those the creator has made meanwhile', async t => {
  const { root, heard, say, until } = setup(t, [
    change('BAD1\n', done('Done.')),
    change('let fine\n', done('Done.')),
  ])
  // A type check that takes each word BAD for an error, and that would mix up two runs at a time.
  const tsc = `
    const { existsSync, readdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs')
    if (existsSync('.runs')) console.log('two.js(1,1): error TS1: Two at once.')
    writeFileSync('.runs', '')
    for (const f of readdirSync('.').filter(f => f.endsWith('.js')))
      for (const [i] of readFileSync(f, 'utf8').matchAll(/BAD\\d/g).map((m, i) => [i, m])) console.log(f + '(1,' + i + '): error TS2: ' + readFileSync(f, 'utf8').trim())
    setTimeout(() => rmSync('.runs'), 60)`
  mkdirSync(join(root, 'node_modules/typescript/bin'), { recursive: true })
  writeFileSync(join(root, 'node_modules/typescript/bin/tsc'), tsc)
  writeFileSync(join(root, 'tsconfig.json'), '{}')
  writeFileSync(join(root, 'mine.js'), 'BAD7')
  await say('Do it.')
  const wish = await until('done')
  assert.match(heard[1], /game\.js\(1,0\): error TS2: BAD1/)
  assert.doesNotMatch(heard[1], /mine\.js\(|Two at once/)
  assert.equal(wish.open, undefined)
})

test('the game’s page can’t choose where a model file goes', async t => {
  const { heard, home, say, until } = setup(t, [() => done('Seen.')])
  const models = { 1: 'AAAA', '../../escaped': 'AAAA', '/../../escaped': 'AAAA', 2: 'AAAA' }
  await say('What is it?', {
    pins: [1, '/../../escaped'].map(n => ({ n, pixel: [0, 0], things: [] })),
    pack: { models },
  })
  await until('done')
  assert.deepEqual(
    readdirSync(join(home, 'work')).filter(f => f.endsWith('.glb')),
    ['wish-1-mark-1.glb'],
  )
  assert.match(heard[0], /wish-1-mark-1\.glb/)
})

test('what the creator did by hand before they went on is still there after a stop', async t => {
  const { desk, say, until, turned, read, write } = setup(t, [
    change('let size = 2\n', done('Bigger.')),
    ({ write }) => void write('let size = 3\n'),
  ])
  await say('Bigger.')
  await until('done')
  write('let size = 2 // mine\n')
  await say('More.', { on: true })
  await turned(2)
  await desk.act({ do: 'stop' })
  assert.equal(read(), 'let size = 2 // mine\n')
  assert.match(await desk.act({ do: 'undo', id: 1 }), /game\.js changed after this/)
})

test('an error that comes up when the creator plays on is told with their next words', async t => {
  const { desk, heard, say, until } = setup(t, [
    change('let size = 2\n', done('Bigger.')),
    change('let size = 3\n', done('Bigger still.')),
  ])
  await desk.act({ do: 'loaded', load: 0, errors: ['old trouble'] })
  await say('Bigger.')
  await until('done')
  for (let i = 0; i < 2; i++)
    await desk.act({ do: 'loaded', load: 1, errors: ['old trouble', 'size is too large'] })
  await say('More.')
  await until('done')
  assert.equal(heard[1].match(/since your last change/g).length, 1)
  assert.match(heard[1], /since your last change: size is too large\n/)
  assert.doesNotMatch(heard[1], /old trouble/)
})

test('what a later wish has built on is taken back after it', async t => {
  const { desk, say, until, read } = setup(t, [
    change('let size = 2\n', done('Bigger.')),
    change('let size = 2, red\n', done('Red.')),
    change('let size = 2\n', done('Not red.')),
  ])
  for (const text of ['Bigger.', 'Red.', 'Not red.']) {
    await say(text)
    await until('done')
  }
  // The file is what the first wish made of it, but two others have gone over it.
  assert.match(await desk.act({ do: 'undo', id: 1 }), /game\.js changed after this\. Undo what came later/)
  for (const id of [3, 2, 1]) assert.equal(await desk.act({ do: 'undo', id }), undefined)
  assert.equal(read(), 'let size = 1\n')
})
