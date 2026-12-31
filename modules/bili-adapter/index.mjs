import { createRegistry, event, capability } from '../platform-core/index.mjs'
import { check } from '../platform-core/protocol.mjs'
import { createHost } from '../../bridge/adapters/platform-v1/host.mjs'

const allowed = {
  dm: { scenes: ['dm'], effects: ['read'] },
  browse: { scenes: ['browse', 'watch'], effects: ['read', 'save'] },
  social: { scenes: ['social'], effects: ['read', 'publish', 'delete'] }
}

function isObjectRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function evaluatePolicy(policy, ctx) {
  try {
    const granted = policy(ctx)
    if (granted && typeof granted.then === 'function') {
      Promise.resolve(granted).catch(() => {})
      return false
    }
    return granted === true
  } catch {
    return false
  }
}

// Only explicitly supplied service implementations can be reached. No live transport here.
export function createBiliAdapter(options = {}) {
  check(isObjectRecord(options), 'invalid_options')
  const { plugins = {}, services = {}, policy } = options
  check(typeof policy === 'function', 'missing_policy')
  check(isObjectRecord(plugins), 'bad_plugin')
  check(isObjectRecord(services), 'invalid_options')

  const registry = createRegistry()
  for (const [key, install] of Object.entries(plugins)) {
    const rule = Object.hasOwn(allowed, key) && allowed[key]
    check(rule && typeof install === 'function', 'bad_plugin')
    const service = Object.hasOwn(services, key) ? services[key] : undefined
    install({
      register(def, fn) {
        const spec = capability(def)
        check(
          spec.name.startsWith('bili.' + key + '_')
          && rule.effects.includes(spec.effect)
          && spec.scenes.every(s => rule.scenes.includes(s)),
          'plugin_boundary'
        )
        registry.register(spec, fn)
      },
      service
    })
  }

  const host = createHost(registry)
  function start(input, startOptions) {
    check(isObjectRecord(startOptions), 'invalid_options')
    const { turnId, scene } = startOptions
    const source = event(input)
    check(
      source.platform === 'bili'
      && typeof scene === 'string'
      && Object.values(allowed).some(rule => rule.scenes.includes(scene)),
      'wrong_platform_or_scene'
    )
    return host.start(source, {
      turnId,
      scene,
      authorize(ctx) {
        // Public actions remain disabled until their policy and receipts are reviewed.
        if (ctx.def.effect !== 'read') return false
        return evaluatePolicy(policy, ctx)
      }
    })
  }

  return Object.freeze({ start, dispose: host.dispose })
}
