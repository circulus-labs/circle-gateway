// The user's model settings: which model the agent runs, its reasoning effort, and the custom
// provider endpoints the user added. The gateway is their home (the meta table), and the
// conversation passes them on: the model and effort to `initialize`, the endpoints to agent-host
// (`circle/settings.apply`), which writes them where the circle profile reads them.
//
// config.json seeds them on install. The file is read at every start and imported again only when
// its settings changed since the last import, so editing the file works and changes made from a
// device stay until then. Its `credentials` are provider keys: they are handed to the agent
// container once and then removed from the file; the gateway itself never stores keys.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  customKeyName,
  IDLE_COMPACT_DEFAULT_HOURS,
  parseCustomProvider,
  REASONING_EFFORTS,
  type ContextSettings,
  type CustomProvider,
  type ModelSettings,
  type ModelsResponse,
  type ProviderInfo,
  type ReasoningEffort,
  type SettingsPatch,
} from '@circle/protocol'
import { parseModelRef } from './model-ref.js'
import type { Store } from './store.js'

const SETTINGS_KEY = 'model_settings'
const IMPORT_HASH_KEY = 'config_import_hash'
const LAST_ERROR_KEY = 'model_settings_error'

/** Credential names are environment-variable-style, e.g. OPENAI_API_KEY. */
export const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * Route ids the circle profile serves itself (circle-agent bundle/providers.json), so a custom
 * endpoint cannot take them. The agent's catalog, once known, is checked as well.
 */
const RESERVED_ROUTES = new Set([
  'deepseek', 'deepseek-official', 'deepseek-account', 'openai', 'openai-codex', 'anthropic', 'google', 'google-vertex', 'openrouter', 'xai',
  'mistral', 'groq', 'cerebras', 'together', 'fireworks', 'huggingface', 'nvidia', 'vercel-ai-gateway', 'moonshotai', 'zai', 'minimax', 'azure', 'amazon-bedrock',
])

export class SettingsError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 501 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The agent's model catalog (`circle/models.list`), as agent-host serves it. */
export interface AgentCatalog {
  providers: Array<{ id: string; name: string; key?: string; models: ProviderInfo['models'] }>
}

/** What agent-host writes to the settings file for one custom endpoint (see circle-agent bundle/cordis.patch.yml). */
interface AgentRoute {
  displayName: string
  api: string
  baseURL: string
  models: string[]
  key?: string
  contextWindow?: number
  maxTokens?: number
}

export interface ConfigImport {
  /** The settings in the file were new and are now the current ones. */
  imported: boolean
  /** Provider keys from the file, to hand to the agent. */
  credentials: Record<string, string>
  problems: string[]
}

export class ModelSettingsStore {
  constructor(
    private readonly store: Store,
    private readonly defaultModel: string,
  ) {}

  get(): ModelSettings {
    const raw = this.store.getMeta(SETTINGS_KEY)
    if (raw) {
      try {
        return JSON.parse(raw) as ModelSettings
      } catch {
        // fall through to the defaults
      }
    }
    return { revision: 0, model: this.defaultModel, providers: {} }
  }

  lastError(): string | undefined {
    return this.store.getMeta(LAST_ERROR_KEY) || undefined
  }

  /**
   * Applies a device's change. `catalog` (when known) rejects models the agent cannot run.
   * Returns what changed, so the conversation knows whether to restart the runtime or resend the
   * endpoints.
   */
  update(patch: SettingsPatch, catalog?: AgentCatalog): { settings: ModelSettings; modelChanged: boolean; providersChanged: boolean } {
    const current = this.get()
    if (patch.revision !== current.revision) throw new SettingsError(409, 'conflict', 'settings changed on another device; reload them and try again')
    const next: ModelSettings = { ...current, providers: { ...current.providers } }
    if (patch.providers) {
      for (const [id, provider] of Object.entries(patch.providers)) {
        if (provider === null) delete next.providers[id]
        else {
          if (this.reserved(id, catalog)) throw new SettingsError(400, 'invalid', `"${id}" is a built-in provider; pick another id for the endpoint`)
          next.providers[id] = provider
        }
      }
    }
    if (patch.model !== undefined) next.model = patch.model
    if (patch.reasoning === null) delete next.reasoning
    else if (patch.reasoning !== undefined) next.reasoning = patch.reasoning
    if (patch.compactAt === null) delete next.compactAt
    else if (patch.compactAt !== undefined) next.compactAt = patch.compactAt
    if (patch.idleCompactHours === null) delete next.idleCompactHours
    else if (patch.idleCompactHours !== undefined) next.idleCompactHours = patch.idleCompactHours
    if (patch.compactModel === null) delete next.compactModel
    else if (patch.compactModel !== undefined) next.compactModel = patch.compactModel
    if (patch.compactDivider === null || patch.compactDivider === true) delete next.compactDivider
    else if (patch.compactDivider !== undefined) next.compactDivider = patch.compactDivider
    if (patch.context === null || (patch.context && Object.keys(patch.context).length === 0)) delete next.context
    else if (patch.context !== undefined) next.context = patch.context
    this.check(next, catalog)
    const modelChanged = next.model !== current.model || next.reasoning !== current.reasoning
    const providersChanged = this.agentHash(next) !== this.agentHash(current)
    // The idle point and the divider only matter here; nothing goes to the agent for them.
    if (!modelChanged && !providersChanged && JSON.stringify(next) === JSON.stringify(current)) return { settings: current, modelChanged, providersChanged }
    return { settings: this.save(next), modelChanged, providersChanged }
  }

  /** The agent refused the model: put back the last one that worked and remember why. */
  rollback(to: { model: string; reasoning?: ReasoningEffort }, reason: string): ModelSettings {
    const current = this.get()
    const next: ModelSettings = { ...current, model: to.model }
    if (to.reasoning) next.reasoning = to.reasoning
    else delete next.reasoning
    this.store.setMeta(LAST_ERROR_KEY, `${current.model}: ${reason}`)
    return this.save(next, false)
  }

  /** The routes agent-host writes for the circle profile, and their hash (what the agent reports back). */
  agentRoutes(settings = this.get()): Record<string, AgentRoute> {
    const routes: Record<string, AgentRoute> = {}
    for (const id of Object.keys(settings.providers).sort()) {
      const p = settings.providers[id]!
      routes[id] = {
        displayName: p.name,
        api: p.api,
        baseURL: p.baseURL,
        models: p.models,
        ...(p.requiresKey ? { key: customKeyName(id) } : {}),
        ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
        ...(p.maxTokens ? { maxTokens: p.maxTokens } : {}),
      }
    }
    return routes
  }

  /**
   * When to compact the conversation and which model writes the summary, for the settings file;
   * undefined: the agent's defaults (80% of the window, the conversation's own model).
   */
  agentCompaction(settings = this.get()): { thresholdTokens?: number; summarization?: { provider: string; model: string } } | undefined {
    let summarization: { provider: string; model: string } | undefined
    if (settings.compactModel) {
      try {
        summarization = parseModelRef(settings.compactModel)
      } catch {
        // checked when set; a broken one means the default
      }
    }
    if (!settings.compactAt && !summarization) return undefined
    return { ...(settings.compactAt ? { thresholdTokens: settings.compactAt } : {}), ...(summarization ? { summarization } : {}) }
  }

  /** Hours of the user being away after which the conversation is compacted; 0: never. */
  idleCompactHours(settings = this.get()): number {
    return settings.idleCompactHours ?? IDLE_COMPACT_DEFAULT_HOURS
  }

  /** The context modules for the settings file (circle-agent bundle/lib/context.js); undefined: the defaults. */
  agentContext(settings = this.get()): ContextSettings | undefined {
    return settings.context && Object.keys(settings.context).length > 0 ? settings.context : undefined
  }

  agentHash(settings = this.get()): string {
    const routes = this.agentRoutes(settings)
    const compaction = this.agentCompaction(settings)
    const context = this.agentContext(settings)
    // Without a compaction point or context settings the hash is the routes' alone, as before they existed.
    const hashed = compaction || context ? { providers: routes, ...(compaction ? { compaction } : {}), ...(context ? { context } : {}) } : routes
    return createHash('sha256').update(JSON.stringify(hashed)).digest('hex').slice(0, 32)
  }

  /** Credential names the settings pane shows: every catalog provider's and each custom endpoint's. */
  credentialNames(catalog?: AgentCatalog, settings = this.get()): string[] {
    const names = new Set<string>()
    for (const p of catalog?.providers ?? []) if (p.key) names.add(p.key)
    for (const [id, p] of Object.entries(settings.providers)) if (p.requiresKey) names.add(customKeyName(id))
    return [...names]
  }

  /** A key may be set only for a provider that uses it (or any well-formed name while the catalog is unknown). */
  checkCredentialName(name: string, catalog?: AgentCatalog): void {
    if (!CREDENTIAL_NAME.test(name)) throw new SettingsError(400, 'invalid', 'the credential name must look like OPENAI_API_KEY')
    if (catalog && !this.credentialNames(catalog).includes(name)) throw new SettingsError(404, 'not_found', `no provider uses ${name}`)
  }

  /** Every provider and model the agent can run: its catalog, then the user's endpoints. */
  models(catalog?: AgentCatalog): ModelsResponse {
    const providers: ProviderInfo[] = (catalog?.providers ?? []).map(p => ({ id: p.id === 'deepseek-official' ? 'deepseek' : p.id, name: p.name, ...(p.key ? { keyName: p.key } : {}), custom: false, models: p.models }))
    for (const [id, p] of Object.entries(this.get().providers)) {
      providers.push({ id, name: p.name, ...(p.requiresKey ? { keyName: customKeyName(id) } : {}), custom: true, models: p.models.map(m => ({ id: m, name: m })) })
    }
    return { providers, complete: catalog !== undefined }
  }

  // ------------------------------------------------------------------ config.json

  /** Reads config.json (absent: nothing to do). See the file header for the rules. */
  importFile(path: string): ConfigImport {
    const result: ConfigImport = { imported: false, credentials: {}, problems: [] }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.problems.push(`cannot read ${path}: ${(error as Error).message}`)
      return result
    }
    let config: Record<string, unknown>
    try {
      config = JSON.parse(text)
      if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error('not an object')
    } catch (error) {
      result.problems.push(`${path} is not a JSON object (${(error as Error).message}); ignored`)
      return result
    }

    if (config.credentials !== undefined) {
      if (typeof config.credentials !== 'object' || config.credentials === null) result.problems.push('credentials must be an object of NAME: key')
      else {
        for (const [name, value] of Object.entries(config.credentials)) {
          if (!CREDENTIAL_NAME.test(name)) result.problems.push(`credentials.${name}: the name must look like OPENAI_API_KEY`)
          else if (typeof value === 'string' && value.trim() !== '') result.credentials[name] = value.trim()
        }
      }
    }

    const part = { model: config.model, reasoning: config.reasoning, providers: config.providers }
    const hash = createHash('sha256').update(JSON.stringify(part)).digest('hex')
    if (this.store.getMeta(IMPORT_HASH_KEY) === hash) return result
    try {
      const current = this.get()
      const next: ModelSettings = {
        revision: current.revision,
        model: current.model,
        providers: current.providers,
        ...(current.reasoning ? { reasoning: current.reasoning } : {}),
        ...(current.compactAt ? { compactAt: current.compactAt } : {}),
        ...(current.idleCompactHours !== undefined ? { idleCompactHours: current.idleCompactHours } : {}),
        ...(current.compactModel ? { compactModel: current.compactModel } : {}),
        ...(current.compactDivider !== undefined ? { compactDivider: current.compactDivider } : {}),
        ...(current.context ? { context: current.context } : {}),
      }
      if (part.model !== undefined) {
        if (typeof part.model !== 'string') throw new Error('model must be "provider/model"')
        next.model = part.model.trim()
      }
      if (part.reasoning !== undefined) {
        if (part.reasoning === null) delete next.reasoning
        else if (REASONING_EFFORTS.includes(part.reasoning as ReasoningEffort)) next.reasoning = part.reasoning as ReasoningEffort
        else throw new Error(`reasoning must be one of ${REASONING_EFFORTS.join(', ')}`)
      }
      if (part.providers !== undefined) {
        if (typeof part.providers !== 'object' || part.providers === null) throw new Error('providers must be an object')
        next.providers = {}
        for (const [id, value] of Object.entries(part.providers)) {
          const parsed = parseCustomProvider(id, value)
          if ('error' in parsed) throw new Error(parsed.error)
          if (this.reserved(id)) throw new Error(`"${id}" is a built-in provider; pick another id for the endpoint`)
          next.providers[id] = parsed
        }
      }
      this.check(next)
      this.save(next)
      this.store.setMeta(IMPORT_HASH_KEY, hash)
      result.imported = true
    } catch (error) {
      result.problems.push(`${path}: ${(error as Error).message}; its settings were not imported`)
    }
    return result
  }

  /**
   * Removes the keys from config.json once the agent has them. False when the file cannot be
   * written (a read-only mount): the caller tells the user to delete them by hand.
   */
  stripCredentials(path: string): boolean {
    try {
      const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      if (config.credentials === undefined) return true
      delete config.credentials
      writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
      return true
    } catch {
      return false
    }
  }

  // ------------------------------------------------------------------ helpers

  private reserved(id: string, catalog?: AgentCatalog): boolean {
    return RESERVED_ROUTES.has(id) || (catalog?.providers.some(p => p.id === id) ?? false)
  }

  /** The model must parse, and (when the catalog is known) be one the agent can run with that effort. */
  private check(settings: ModelSettings, catalog?: AgentCatalog): void {
    if (settings.compactModel) {
      let summary: { provider: string; model: string }
      try {
        summary = parseModelRef(settings.compactModel)
      } catch (error) {
        throw new SettingsError(400, 'invalid', `compactModel: ${(error as Error).message}`)
      }
      const custom = settings.providers[summary.provider]
      if (custom && !custom.models.includes(summary.model)) throw new SettingsError(400, 'invalid', `${summary.provider} does not list the model ${summary.model}`)
      if (!custom && catalog && !catalog.providers.some(p => p.id === summary.provider && p.models.some(m => m.id === summary.model))) {
        throw new SettingsError(400, 'invalid', `the agent has no model ${settings.compactModel} to write summaries with`)
      }
    }
    let route: { provider: string; model: string }
    try {
      route = parseModelRef(settings.model)
    } catch (error) {
      throw new SettingsError(400, 'invalid', (error as Error).message)
    }
    const custom = settings.providers[route.provider]
    if (custom) {
      if (!custom.models.includes(route.model)) throw new SettingsError(400, 'invalid', `${route.provider} does not list the model ${route.model}`)
      return
    }
    if (!catalog) return
    const provider = catalog.providers.find(p => p.id === route.provider)
    if (!provider) throw new SettingsError(400, 'invalid', `no provider "${route.provider}"; add it as an endpoint first`)
    const model = provider.models.find(m => m.id === route.model)
    if (!model) throw new SettingsError(400, 'invalid', `${provider.name} has no model "${route.model}"`)
    if (settings.reasoning !== undefined && !(model.efforts ?? []).includes(settings.reasoning)) {
      throw new SettingsError(400, 'invalid', model.efforts?.length ? `${model.id} takes reasoning ${model.efforts.join(', ')}` : `${model.id} has no reasoning setting`)
    }
  }

  private save(settings: ModelSettings, clearError = true): ModelSettings {
    const next = { ...settings, revision: this.get().revision + 1 }
    this.store.setMeta(SETTINGS_KEY, JSON.stringify(next))
    if (clearError) this.store.setMeta(LAST_ERROR_KEY, '')
    return next
  }
}
