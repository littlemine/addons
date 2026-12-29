import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { Codex, answerOf } from '../src/host/agent.ts'
import { instructions, mark, told } from '../src/host/brief.ts'
import { added, unreadable } from '../src/host/check.ts'
import { commandOf, inject, serveGame } from '../src/host/game.ts'
import { Conflict, History } from '../src/host/history.ts'
import { readSetup } from '../src/host/setup.ts'

/** A folder with these files, gone after the test. */
function folder(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'editor-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const [path, text] of Object.entries(files)) put(path, text)
  return { root, put, read: path => readFileSync(join(root, path), 'utf8') }
}

test('a wish is taken back and brought back as one, with new and removed files', t => {
  const game = folder(t, { 'src/a.js': 'one\n', 'src/gone.js': 'old\n', 'node_modules/x/i.js': 'x' })
  const history = new History(game.root, folder(t).root)
  game.put('src/a.js', 'one\ntwo\n')
  game.put('models/lamp.glb', 'model')
  rmSync(join(game.root, 'src/gone.js'))
  game.put('node_modules/x/i.js', 'y')
  assert.deepEqual(history.keep(1).changes, [
    { path: 'models/lamp.glb', kind: 'new' },
    { path: 'src/a.js', kind: 'changed' },
    { path: 'src/gone.js', kind: 'gone' },
  ])
  assert.deepEqual(history.look(), [])
  history.undo(1)
  assert.equal(game.read('src/a.js'), 'one\n')
  assert.equal(game.read('src/gone.js'), 'old\n')
  assert.ok(!existsSync(join(game.root, 'models/lamp.glb')))
  history.redo(1)
  assert.equal(game.read('src/a.js'), 'one\ntwo\n')
  assert.equal(game.read('models/lamp.glb'), 'model')
  assert.deepEqual(
    readdirSync(join(game.root, 'src')),
    ['a.js'],
    'nothing of the editor stays in the project',
  )
})

test('later work is never written over', t => {
  const game = folder(t, { 'a.js': '1', 'b.js': '1' })
  const history = new History(game.root, folder(t).root)
  game.put('a.js', '2')
  game.put('b.js', '2')
  history.keep(1)
  game.put('b.js', 'the creator’s own')
  assert.throws(
    () => history.undo(1),
    e => e instanceof Conflict && e.paths.join() === 'b.js',
  )
  assert.equal(game.read('a.js'), '2', 'all of it or nothing')
})

test('what comes and goes between two rounds of a wish is no part of it', t => {
  const game = folder(t, { 'a.js': '1' })
  const history = new History(game.root, folder(t).root)
  game.put('notes.txt', 'on the way')
  assert.equal(history.keep(1).more, true)
  rmSync(join(game.root, 'notes.txt'))
  game.put('a.js', '2')
  assert.deepEqual(history.keep(1).changes, [{ path: 'a.js', kind: 'changed' }])
  assert.equal(history.keep(1).more, false)
  game.put('notes.txt', 'the creator’s own')
  history.undo(1)
  assert.deepEqual([game.read('a.js'), game.read('notes.txt')], ['1', 'the creator’s own'])
})

test('an editor that ended while the agent worked still knows what it had changed', t => {
  const game = folder(t, { 'a.js': '1', 'b.js': '1' })
  const home = folder(t).root
  new History(game.root, home)
  game.put('a.js', '2')
  game.put('new.js', '1')
  const history = new History(game.root, home, true)
  assert.deepEqual(history.keep(1).changes, [
    { path: 'a.js', kind: 'changed' },
    { path: 'new.js', kind: 'new' },
  ])
  history.undo(1)
  assert.deepEqual(readdirSync(game.root).sort(), ['a.js', 'b.js'])
  assert.equal(game.read('a.js'), '1')
})

test('two wishes that follow each other are taken back one by one', t => {
  const game = folder(t, { 'a.js': '1' })
  const history = new History(game.root, folder(t).root)
  game.put('a.js', '2')
  history.keep(1)
  game.put('a.js', '3')
  history.keep(2)
  assert.throws(() => history.undo(1), Conflict)
  history.undo(2)
  history.undo(1)
  assert.equal(game.read('a.js'), '1')
})

test('the script comes before the first one of the page', () => {
  const first = (html, before) => assert.ok(inject(html, 'X').startsWith(`${before}<script>X</script>`), html)
  first('<!doctype html><html><head><script src=a.js></script>', '<!doctype html><html><head>')
  first('<!DOCTYPE html>\n<html lang="de">\n<body>', '<!DOCTYPE html>\n<html lang="de">')
  first('<!doctype html><header>no head</header>', '<!doctype html>')
  first('<canvas>', '')
})

/** Asks as a browser does for a page. `fetch` would not send the header. */
const page = url =>
  new Promise((done, fail) =>
    get(url, { headers: { 'sec-fetch-dest': 'iframe' } }, async r =>
      done([r.statusCode, (await r.toArray()).join('')]),
    ).on('error', fail),
  )
const text = async (url, headers) => {
  const r = await fetch(url, { headers })
  return [r.status, await r.text()]
}

test('a plain page is served with the script, and nothing outside its folder is', async t => {
  const all = folder(t, {
    'secret.txt': 'no',
    'game/index.html': '<head></head>',
    'game/a b.js': '1\n2',
    'game/.env': 'KEY',
  })
  const root = join(all.root, 'game')
  symlinkSync(join(all.root, 'secret.txt'), join(root, 'link.txt'))
  const game = await serveGame({
    root,
    page: 'index.html',
    port: 0,
    script: () => 'X',
    editor: () => 'http://127.0.0.1:7',
  })
  t.after(() => game.close())
  const ask = (path, headers) => text(new URL(path, game.url), headers)
  assert.deepEqual(await page(game.url), [200, '<head><script>X</script></head>'])
  assert.deepEqual(await ask('/'), [200, '<head></head>'], 'only a page in a frame gets it')
  assert.deepEqual(await ask('/', { 'sec-fetch-dest': 'document' }), [200, '<head></head>'])
  const raw = headers => new Promise(done => get(game.url, { headers }, answer => done(answer.resume())))
  const framed = await raw({ 'sec-fetch-dest': 'iframe' })
  assert.equal(framed.headers['content-security-policy'], 'frame-ancestors http://127.0.0.1:7')
  for (const host of ['127.0.0.1:80.example.com', 'localhost:80'])
    assert.equal((await raw({ host })).statusCode, 403)
  assert.deepEqual(await ask('/a%20b.js'), [200, '1\n2'])
  assert.deepEqual(await ask('/a%20b.js', { range: 'bytes=2-' }), [206, '2'])
  assert.equal((await ask('/%2e%2e/secret.txt'))[0], 404)
  assert.equal((await ask('/..%2fsecret.txt'))[0], 404)
  assert.equal((await ask('/.env'))[0], 404)
  assert.equal((await ask('/link.txt'))[0], 404)
  assert.equal((await ask('/%'))[0], 400)
  assert.equal(await game.source(`${game.url}a%20b.js:2:1`), 'a b.js:2')
  assert.equal(await game.source('http://127.0.0.1:9/a.js:2:1'), undefined)
  assert.equal(readFileSync(join(root, 'index.html'), 'utf8'), '<head></head>')
})

test('a project is served by its own command, wherever its page is', async t => {
  const map = {
    version: 3,
    sources: ['world.ts'],
    sourcesContent: ['let a: number\nlet b: number\n'],
    names: [],
    mappings: 'AACA',
  }
  const served = `let b\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
  const { root } = folder(t, {
    'package.json': '{"scripts":{"dev":"node tools/prepare.js && node tools/serve.js","start":"no"}}',
    'tools/prepare.js': "require('node:fs').writeFileSync('ready', '')",
    'tools/serve.js': `
      require('node:fs').readFileSync('ready')
      const server = require('node:http').createServer((q, r) => {
        if (q.url === '/old') return r.writeHead(302, { location: 'http://' + q.headers.host + '/walk/' }).end()
        const page = q.url === '/walk/'
        r.writeHead(200, { 'content-type': page ? 'text/html' : 'text/javascript', 'x-host': q.headers.host })
        r.end(page ? '<head></head>' : ${JSON.stringify(served)})
      })
      server.on('upgrade', (q, s) => s.end('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n' + q.headers.origin))
      server.listen(0, '127.0.0.1', () => console.log('\\x1b[32mLocal\\x1b[0m: http://localhost:' + server.address().port + '/walk/'))`,
    'other/world.ts': 'let a: string\nlet b: string\n',
    'walk/world.ts': 'let a: number\nlet b: number\n',
  })
  const said = []
  const game = await serveGame({ root, port: 0, script: () => 'X', editor: () => '', log: l => said.push(l) })
  const talk = origin =>
    new Promise((done, fail) =>
      get(new URL('/', game.url), { headers: { connection: 'Upgrade', upgrade: 'websocket', origin } })
        .on('upgrade', async (_, socket, head) => done(String(head) + (await socket.toArray()).join('')))
        .on('error', fail),
    )
  try {
    assert.match(game.url, /:\d+\/walk\/$/)
    assert.deepEqual(await page(game.url), [200, '<head><script>X</script></head>'])
    assert.equal((await text(game.url))[1], '<head></head>')
    const moved = await fetch(new URL('/old', game.url), { redirect: 'manual' })
    assert.equal(moved.headers.get('location'), '/walk/', 'the page stays with the relay')
    assert.equal(
      await game.source(new URL('/world.ts:1:1', game.url).href),
      'walk/world.ts:2',
      'by its text, not by its name',
    )
    await assert.rejects(talk('http://x'), 'a page from elsewhere does not talk to the dev server')
    assert.match(
      await talk(new URL(game.url).origin),
      /^http:\/\/localhost:\d+$/,
      'the dev server hears its own page',
    )
    assert.ok(said.some(l => l.startsWith('Local: ')))
  } finally {
    await game.close()
  }
})

test('a command that does not get there says why', async t => {
  const { root, put } = folder(t, {
    'package.json': '{"scripts":{"dev":"node -e \\"console.error(9 + 1); process.exit(3)\\""}}',
  })
  await assert.rejects(
    serveGame({ root, port: 0, script: () => '', editor: () => '' }),
    /ended \(3\):[\s\S]*10/,
  )
  assert.throws(() => commandOf(root, 'walk'), /no script "walk"\. It has dev/)
  put('package.json', '{"scripts":{"dev":"vite"},"devDependencies":{"vite":"^7"}}')
  put('pnpm-lock.yaml', '')
  assert.throws(() => commandOf(root), /"pnpm install"/)
  assert.equal(commandOf(folder(t).root), undefined)
})

test('programs come from the creator’s own setup, never from the game', t => {
  const game = folder(t, { 'threert-editor.json': '{}', 'tool.sh': '' }).root
  const own = folder(t)
  const file = join(own.root, 'setup.json')
  const read = value => {
    own.put('setup.json', JSON.stringify(value))
    return readSetup(game, file)
  }
  assert.deepEqual(readSetup(game, join(own.root, 'none.json')), { agent: 'claude', programs: [] })
  assert.equal(
    read({ agent: 'codex', programs: [{ run: 'shaper', use: 'Makes models.' }] }).programs[0].run,
    'shaper',
  )
  assert.throws(() => readSetup(game, join(game, 'threert-editor.json')), /lies in the game/)
  assert.throws(() => read({ programs: [{ run: join(game, 'tool.sh'), use: 'x' }] }), /lies in the game/)
  assert.throws(() => read({ programs: [{ run: 'a; rm -rf b', use: 'x' }] }), /shell/)
  assert.throws(() => read({ programs: [{ run: '/no/such/file', use: 'x' }] }), /there is no/)
  assert.throws(() => read({ programs: [{ run: 'bin/shaper', use: 'x' }] }), /whole path/)
  assert.throws(() => read({ program: [] }), /"program"/)
})

test('the agent hears what was clicked, where from, and what the creator says', () => {
  const thing = {
    path: ['Scene', 'lamp'],
    kind: 'Mesh',
    at: [1, 2, 3],
    size: [1, 1, 1],
    made: ['u:4:1'],
    by: 'ray',
  }
  const text = mark({ n: 2, pixel: [0.5, 0.5], point: [1, 2, 3.456], things: [thing] }, () => [
    'src/lamp.js:4',
  ])
  assert.match(text, /Mark 2: the point \(1, 2, 3\.46\)/)
  assert.match(text, /Scene > lamp; .*put there by src\/lamp\.js:4/)
  assert.match(
    mark({ n: 1, pixel: [0, 0], things: [] }, () => []),
    /nothing was found/,
  )
  assert.match(
    told('bigger', [text], undefined, ['News.'], []),
    /^News\.\nMark 2[\s\S]*\nThe creator says: bigger$/,
  )
  assert.ok(!instructions([], '/w').includes('# Programs'))
  assert.match(instructions([{ run: 'shaper', use: 'Makes models.' }], '/w'), /- shaper: Makes models\./)
})

test('an answer has a form, or it is none', () => {
  const ask = { outcome: 'ask', say: 'Where?', wants: 'place', choices: [] }
  assert.deepEqual(answerOf(JSON.stringify(ask)), ask)
  assert.deepEqual(answerOf({ outcome: 'done', say: 'Bigger.', wants: 'words', choices: [] }), {
    outcome: 'done',
    say: 'Bigger.',
  })
  assert.throws(() => answerOf({ outcome: 'perhaps', say: 'x' }))
})

test('Codex gets pictures and goes on in the same thread', async t => {
  const { root, put, read } = folder(t)
  // In place of the command: it notes what it was called with.
  put(
    'codex',
    `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(join(root, 'calls'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }))
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"outcome":"done","say":"Yes."}' } }))`,
  )
  chmodSync(join(root, 'codex'), 0o755)
  const { PATH } = process.env
  process.env.PATH = `${root}${delimiter}${PATH}`
  t.after(() => (process.env.PATH = PATH))
  const agent = new Codex(
    { agent: 'codex', programs: [] },
    { root, work: join(root, 'work'), instructions: '' },
  )
  for (const text of ['One.', 'Two.'])
    assert.equal((await agent.turn({ text, pictures: ['AAAA', 'BBBB'] }, () => {})).say, 'Yes.')
  const [first, second] = read('calls')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
  assert.ok(!first.includes('resume'))
  assert.deepEqual(second.slice(-3), ['resume', 'thread-1', '-'])
  // Whatever follows a picture is taken for another one, up to the next option.
  assert.match(second[second.lastIndexOf('-i') + 2], /^--/)
})

test('files that cannot be read are found before the game is loaded', async t => {
  const { root } = folder(t, {
    'a.ts': 'const a: number = 1',
    'b.js': 'let = = 2',
    'c.json': '{',
    'd.glb': 'no model',
  })
  const wrong = await unreadable(
    root,
    ['a.ts', 'b.js', 'c.json', 'd.glb'].map(path => ({ path, kind: 'changed' })),
  )
  assert.deepEqual(
    wrong.map(w => w.split(':')[0]),
    ['b.js', 'c.json', 'd.glb'],
  )
  assert.match(wrong[0], /^b\.js:1: /)
})

test('only type errors that are new count, wherever the lines have moved to', () => {
  const old = 'src/a.ts(3,1): error TS1: x'
  assert.deepEqual(added([old], ['src/a.ts(9,1): error TS1: x', 'src/a.ts(4,1): error TS2: y']), [
    'src/a.ts(4,1): error TS2: y',
  ])
  assert.equal(added([old], [old, old]).length, 1)
})
