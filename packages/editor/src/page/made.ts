// Where things come from: the line of the game's code that put an object into the scene, and the file that a model was
// loaded from. three.js runs as it does without this. It is only watched.
import type { Mesh, Object3D, Scene } from 'three/webgpu'

/** The name that this script has in a stack. */
export const OWN = 'threert-editor.js'
/** So much of the start of a game may go into remembering lines, in milliseconds. */
const PATIENCE = 200

export class Made {
  /** How many objects have been put into others. */
  count = 0
  /** Called just before the first one. */
  first?: () => void
  private readonly stacks = new WeakMap<object, string>()
  private readonly files = new WeakMap<object, string>()
  private readonly patched = new WeakSet<object>()
  /** This script makes an object of three.js, to see where that asks for random numbers. */
  learning = false
  private spent = 0
  private readonly now: () => number

  constructor(now: () => number) {
    this.now = now
  }

  /** Every copy of three.js has classes of its own. */
  watch(scene: Scene) {
    let proto: Record<string, unknown> | null = Object.getPrototypeOf(scene)
    while (proto && !(Object.hasOwn(proto, 'add') && Object.hasOwn(proto, 'raycast')))
      proto = Object.getPrototypeOf(proto)
    if (!proto || this.patched.has(proto)) return
    this.patched.add(proto)
    const made = this
    // Its functions have lost their names.
    const Kind = proto.constructor as { new (): unknown; name: string }
    if (Kind.name !== 'Object3D') {
      this.learning = true
      new Kind()
      this.learning = false
    }
    const add = proto.add as (...objects: Object3D[]) => Object3D
    proto.add = function (this: Object3D, ...objects: Object3D[]) {
      // It adds each of them by itself.
      if (objects.length > 1) return add.apply(this, objects)
      if (!made.count && objects.length) made.first?.()
      made.count += objects.length
      if (made.spent < PATIENCE) made.note(objects)
      return add.apply(this, objects)
    }
  }

  private note(objects: Object3D[]) {
    const from = this.now()
    const { stackTraceLimit } = Error
    Error.stackTraceLimit = 16
    const { stack } = new Error()
    Error.stackTraceLimit = stackTraceLimit
    for (const o of objects) if (o && !this.stacks.has(o)) this.stacks.set(o, stack ?? '')
    this.spent += this.now() - from
  }

  /** A loader of three.js. What it loads gets the address that it came from. */
  loader(l: Record<string, unknown>) {
    const load = l.load as
      | ((url: unknown, done?: (...results: unknown[]) => void, ...rest: unknown[]) => unknown)
      | undefined
    if (typeof load !== 'function') return
    const { files } = this
    l.load = function (url: unknown, done?: (...results: unknown[]) => void, ...rest: unknown[]) {
      const base = (l.path as string | undefined) ?? ''
      const noted = function (this: unknown, ...results: unknown[]) {
        const [result] = results
        const { scene, scenes } = (result ?? {}) as { scene?: Object3D; scenes?: Object3D[] }
        for (const root of scenes ?? [scene ?? (result as Object3D)])
          root?.traverse?.((o: Object3D) => {
            const { geometry } = o as Mesh
            // Copies of a model share its geometry.
            if (geometry) files.set(geometry, base + String(url))
          })
        done?.apply(this, results)
      }
      return load.call(this, url, noted, ...rest)
    }
  }

  fileOf(o: Object3D): string | undefined {
    const { geometry } = o as Mesh
    return geometry && this.files.get(geometry)
  }

  /** Lines of the game's own code, from the object upwards, as `address:line:column`. */
  linesOf(object: Object3D): string[] {
    const out: string[] = []
    for (let o: Object3D | null = object; o && out.length < 6; o = o.parent)
      for (const line of (this.stacks.get(o) ?? '').split('\n')) {
        const place = /((?:https?|file):\/\/[^\s)]+:\d+:\d+)/.exec(line)?.[1]
        if (!place || place.includes(OWN) || /node_modules|\/three(\.|@|\/)/.test(place)) continue
        if (!out.includes(place)) out.push(place)
        if (out.length >= 6) break
      }
    return out
  }
}
