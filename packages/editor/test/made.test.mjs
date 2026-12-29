import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Loader, LoadingManager, Object3D } from 'three'
import { Made } from '../src/page/made.ts'

/** Loaders as three.js has them: one for bytes, and one for models that uses it. Nothing comes before `come`. */
function loaders(made) {
  const manager = new LoadingManager()
  const waiting = []
  class Bytes extends Loader {
    load(url, done) {
      const whole = this.manager.resolveURL(this.path + url)
      this.manager.itemStart(whole)
      waiting.push(() => {
        done('bytes')
        this.manager.itemEnd(whole)
      })
    }
  }
  class Models extends Loader {
    load(url, done) {
      this.manager.itemStart(url)
      const bytes = new Bytes(this.manager).setPath(this.path)
      made.loader(bytes)
      bytes.load(url, () =>
        waiting.push(() => {
          done({ scene: new Object3D() })
          this.manager.itemEnd(url)
        }),
      )
    }
  }
  const models = new Models(manager).setPath('models/')
  made.loader(models)
  return { manager, models, come: () => waiting.splice(0).forEach(f => f()) }
}

test('a model that comes sooner than on the tape waits for its step, by the name that its loader gives it', () => {
  const made = new Made(() => 0)
  const { manager, models, come } = loaders(made)
  manager.setURLModifier(url => `/v2/${url}`)
  made.due = new Map([
    ['/v2/models/tree.glb', [3, 3]],
    ['tree.glb', [5, 7]],
  ])
  const got = []
  for (const n of [1, 2]) models.load('tree.glb', () => got.push(n))
  come()
  made.hand(3)
  come()
  for (const [step, there] of [
    [4, []],
    [5, [1]],
    [6, [1]],
    [7, [1, 2]],
  ]) {
    made.hand(step)
    assert.deepEqual(got, there, `before step ${step}`)
  }
  assert.equal(made.coming.size, 0)
})

test('a game that stands still gets the next file, and only that', () => {
  const made = new Made(() => 0)
  const { models, come } = loaders(made)
  made.due = new Map([
    ['models/a.glb', [2]],
    ['a.glb', [9]],
  ])
  let got = 0
  models.load('a.glb', () => got++)
  made.hand(2)
  // Nothing has come yet that could be handed over.
  made.hand()
  come()
  come()
  assert.equal(got, 0)
  made.hand()
  assert.equal(got, 1)
})

test('what goes wrong with one file does not keep the others from the game', t => {
  const said = []
  const { reportError } = globalThis
  globalThis.reportError = e => said.push(e.message)
  t.after(() => (globalThis.reportError = reportError))
  const made = new Made(() => 0)
  const { models, come } = loaders(made)
  made.due = new Map(
    ['a', 'b'].flatMap(n => [
      [n, [4]],
      [`models/${n}`, [2]],
    ]),
  )
  const got = []
  models.load('a', () => {
    throw Error('no such bone')
  })
  models.load('b', () => got.push('b'))
  come()
  made.hand(2)
  come()
  made.hand(4)
  assert.deepEqual([got, said], [['b'], ['no such bone']])
})
