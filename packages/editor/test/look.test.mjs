import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PerspectiveCamera, Scene, Vector3 } from 'three'
import { Look } from '../src/page/look.ts'

test('they fly at a pace that suits what is around them', () => {
  Object.assign(globalThis, { innerWidth: 1000, innerHeight: 600 })
  // They stand on a street whose end is 400 away.
  const camera = new PerspectiveCamera(60, 1000 / 600, 0.1, 1000)
  camera.position.set(0, 1.6, 0)
  const renderer = { domElement: { getBoundingClientRect: () => ({ height: 600 }) } }
  const main = { camera, scene: new Scene(), renderer, area: { x: 0, y: 0, w: 1, h: 1 } }
  let now = 0
  const look = new Look(
    { main: () => main },
    {
      now: () => now,
      under(_x, y) {
        const from = look.camera().at
        const ahead = Math.tan(Math.PI / 6)
        const way = new Vector3(0, ahead * (1 - (2 * y) / 600), -1)
        const far = way.y < 0 ? Math.min(from.y / -way.y, 400 + from.z) : 400 + from.z
        return far > 0 ? { point: from.clone().addScaledVector(way, far) } : undefined
      },
      moved() {},
      click() {},
    },
  )
  const fly = seconds => {
    const from = look.camera().at.z
    look.handle({ type: 'keydown', code: 'KeyW' })
    for (const to = now + seconds * 1000; now < to; ) {
      now += 20
      look.frame()
    }
    look.handle({ type: 'keyup', code: 'KeyW' })
    return from - look.camera().at.z
  }
  const first = fly(0.5)
  assert.ok(first > 5 && first < 25, `they flew ${first} m`)
  look.camera().at.z = -398
  const last = fly(0.5)
  assert.ok(last > 0.3 && last < 2, `close to the end they flew ${last} m`)
})
