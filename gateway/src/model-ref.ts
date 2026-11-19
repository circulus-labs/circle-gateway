// Copied from circle-agent/host/src/model-ref.ts (the reference implementation named in
// circle-docs/architecture.md). Keep the two in sync until it moves to a shared package.

// Circle names a model as one string, "provider/model" (for example "deepseek/deepseek-flash"),
// so a user can pick any provider. dsh takes the two halves separately: `provider` is a route
// registered by an LLM adapter plugin (deepseek-official, or a key under dsh-llm-pi-ai's
// `providers`), `model` is the id that route owns. This module converts between the two.

export interface ModelRoute {
  provider: string
  model: string
}

export const DEFAULT_PROVIDER = 'deepseek-official'
export const DEFAULT_MODEL_REF = 'deepseek/deepseek-flash'

/** Short provider names that differ from the dsh route that serves them. */
export const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  deepseek: 'deepseek-official',
}

/**
 * Parses "provider/model". Only the first "/" separates, so model ids that contain "/"
 * (e.g. "openrouter/anthropic/claude-sonnet-4-5") keep them. A bare model id uses
 * DEFAULT_PROVIDER. Unknown providers pass through unchanged as dsh route names.
 */
export function parseModelRef(ref: string, aliases: Readonly<Record<string, string>> = PROVIDER_ALIASES): ModelRoute {
  const text = ref.trim()
  if (!text) throw new Error('model reference is empty; expected "provider/model"')
  const slash = text.indexOf('/')
  if (slash < 0) return { provider: DEFAULT_PROVIDER, model: text }
  const provider = text.slice(0, slash).trim()
  const model = text.slice(slash + 1).trim()
  if (!provider || !model) throw new Error(`invalid model reference "${ref}"; expected "provider/model"`)
  return { provider: aliases[provider] ?? provider, model }
}

/** The canonical "provider/model" string for a route, using the short alias when there is one. */
export function formatModelRef(route: ModelRoute, aliases: Readonly<Record<string, string>> = PROVIDER_ALIASES): string {
  const short = Object.keys(aliases).find(name => aliases[name] === route.provider)
  return `${short ?? route.provider}/${route.model}`
}
