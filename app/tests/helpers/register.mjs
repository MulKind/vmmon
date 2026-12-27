// Resolves what electron-vite normally resolves: `electron`, `@shared/*` and extensionless .ts imports.
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return { url: new URL('./electron-stub.mjs', import.meta.url).href, shortCircuit: true }
    if (spec.startsWith('@shared/')) return next(new URL(`../../src/shared/${spec.slice(8)}.ts`, import.meta.url).href, ctx)
    if (spec.startsWith('.') && ctx.parentURL && !/\.\w+$/.test(spec)) {
      const u = new URL(spec + '.ts', ctx.parentURL)
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx)
    }
    return next(spec, ctx)
  }
})
