const CLOUDFLARE_RUNTIME_STUB = new URL('./cloudflare-workers-stub.mjs', import.meta.url).href

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('cloudflare:')) {
    return { url: CLOUDFLARE_RUNTIME_STUB, shortCircuit: true }
  }
  try {
    return await next(specifier, context)
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) throw error
    if (/\.[cm]?[jt]s$/.test(specifier)) throw error
    return next(`${specifier}.ts`, context)
  }
}
