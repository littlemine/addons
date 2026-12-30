import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3 } from 'three'
import { Look } from '../src/page/look.ts'
import { Picker } from '../src/page/pick.ts'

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
  const first = fly(1)
  assert.ok(first > 2 && first < 12, `they flew ${first} m in a second`)
  // What they have brought close sets the pace.
  look.camera().at.z = -398
  look.handle({ type: 'wheel', clientX: 500, clientY: 300, deltaY: -120 })
  const last = fly(1)
  assert.ok(last > 0.5 && last < 3, `close to the end they flew ${last} m`)
})

/** Somebody stands 6 from a fireplace, in a room that ends 5 to its sides and 7 before it. */
function room(...more) {
  Object.assign(globalThis, { innerWidth: 1000, innerHeight: 600 })
  const camera = new PerspectiveCamera(60, 1000 / 600, 0.1, 1000)
  camera.position.set(0, 1.5, 6)
  const scene = new Scene()
  const wall = (x, z, wide, deep) => {
    const mesh = new Mesh(new BoxGeometry(wide, 4, deep), new MeshBasicMaterial())
    mesh.position.set(x, 2, z)
    scene.add(mesh)
  }
  const walls = [
    [-5.2, 3, 0.4, 9],
    [5.2, 3, 0.4, 9],
    [0, 7.2, 11, 0.4],
    [0, -0.2, 11, 0.4],
  ] // prettier-ignore
  for (const w of [...walls, ...more]) wall(...w)
  scene.updateMatrixWorld()
  const renderer = {
    domElement: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }) },
  }
  const main = { camera, scene, renderer, area: { x: 0, y: 0, w: 1, h: 1 } }
  const stage = { main: () => main, things: s => s.children }
  const picker = new Picker(stage, {})
  const fire = new Vector3(0, 1.5, 0)
  let now = 0
  const look = new Look(stage, {
    now: () => (now += 5),
    under: () => ({ point: fire, facing: new Vector3(0, 0, 1) }),
    room: (free, to) => picker.room(free, to),
    moved() {},
    click() {},
  })
  const at = { x: 500, y: 300 }
  const hand = (type, x = at.x) => {
    at.x = x
    look.handle({ type, clientX: x, clientY: at.y, button: 0, buttons: 1 })
    for (let i = 0; i < 20; i++) look.frame()
  }
  return { look, hand, off: () => look.camera().at.distanceTo(fire) }
}

test('in a room, a camera that goes around something stays before the walls, and goes back out', () => {
  const { look, hand, off } = room()
  hand('pointerdown')
  hand('pointermove', 510)
  assert.ok(Math.abs(off() - 6) < 0.01, 'there is room')
  // A quarter of the way around, less a bit: the wall there begins 5 away. Nobody sees its back from within.
  hand('pointermove', 640)
  assert.ok(off() < 5.4 && off() > 4.5, `it is ${off()} away`)
  hand('pointermove', 510)
  assert.ok(Math.abs(off() - 6) < 0.01, `back out it is ${off()} away`)
  // The wheel ends at the wall behind them.
  hand('pointerup')
  for (let i = 0; i < 30; i++) {
    look.handle({ type: 'wheel', clientX: 500, clientY: 300, deltaY: 120 })
    look.frame()
  }
  assert.ok(off() > 6.5 && off() < 7.4, `with the wheel it is ${off()} away`)
})

test('a post between is no wall', () => {
  const { hand, off } = room([-1.5, 2.6, 0.2, 0.2])
  hand('pointerdown')
  for (let x = 505; x < 565; x++) {
    hand('pointermove', x)
    assert.ok(Math.abs(off() - 6) < 0.01, `at ${x} it is ${off()} away`)
  }
})
