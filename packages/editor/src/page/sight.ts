// Some games choose what they draw by themselves, by where their camera stands: only the houses that it sees, or coarser
// ones far away. From elsewhere, their last picture has holes. Such a game gets to choose again for the free camera, in
// one more frame of its own in which hardly any time passes. Nothing is drawn in it. The first look around tries with up
// to five such frames whether a game chooses. One that counts frames instead of time goes on by two, and by no more.
import type { Mesh, Object3D, PerspectiveCamera } from 'three/webgpu'
import type { FreeCamera } from './camera.ts'
import type { Stage } from './stage.ts'
import type { Time } from './time.ts'

/** What moves further than this in a frame without time counts frames instead of time. */
const STILL = 1e-3

export class Sight {
  private readonly stage: Stage
  private readonly time: Time
  /** Whether the game chooses, and can do it while it is held. Not known before the first look around. */
  private chooses?: boolean
  private away = false

  constructor(stage: Stage, time: Time) {
    this.stage = stage
    this.time = time
  }

  /** Call it when the free camera has moved, and once more when it is gone. */
  choose(free: FreeCamera | undefined) {
    if (free) this.chooses ??= this.asks(free)
    if (!this.chooses || (!free && !this.away)) return
    this.away = !!free
    this.frame(free)
  }

  private frame(free: FreeCamera | undefined) {
    const back = free?.stand()
    this.stage.still = true
    try {
      this.time.still()
    } finally {
      this.stage.still = false
      back?.()
    }
  }

  /** Looks the other way, and then from far away, and compares. */
  private asks(free: FreeCamera): boolean {
    const { scene } = free.view
    // What has passed since the game's last frame is over with this one.
    this.frame(undefined)
    const stood = placesOf(scene)
    this.frame(undefined)
    const stands = placesOf(scene)
    const moved = stands.length !== stood.length || stands.some((v, i) => !(Math.abs(v - stood[i]!) < STILL))
    const here = chosenOf(scene)
    if (moved || !this.stage.main()) return false
    const { at, turned } = free
    const [place, looks] = [at.clone(), turned.clone()]
    const { far = 0 } = free.view.camera as PerspectiveCamera
    free.turn(at.clone(), Math.PI, 0)
    let chooses = false
    for (const away of [0, Number.isFinite(far) ? 2 * far : 1e4]) {
      at.x += away
      this.frame(free)
      chooses ||= chosenOf(scene) !== here
    }
    at.copy(place)
    turned.copy(looks)
    // Whatever else it has turned to the camera turns back.
    this.frame(undefined)
    return chooses
  }
}

function placesOf(scene: Object3D): number[] {
  const out: number[] = []
  scene.traverse(
    o =>
      void out.push(o.position.x, o.position.y, o.position.z, o.quaternion.x, o.quaternion.y, o.quaternion.z),
  )
  return out
}

/** What of each thing would be drawn. */
function chosenOf(scene: Object3D): string {
  const out: unknown[] = []
  scene.traverse(o => {
    const { geometry, count } = o as Mesh & { count?: number }
    const { drawRange, indirect } = (geometry ?? {}) as {
      drawRange?: { start: number; count: number }
      indirect?: { array: ArrayLike<number> }
    }
    let sum = 0
    for (let i = 0; i < (indirect?.array.length ?? 0); i++) sum = (sum * 31 + indirect!.array[i]!) | 0
    out.push(o.visible ? 1 : 0, drawRange?.start, drawRange?.count, count, sum)
  })
  return out.join()
}
