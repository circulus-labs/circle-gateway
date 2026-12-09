// Plugins: the user's settings for the Circle dsh plugins in the agent (circle-plugins) that need no
// account, such as 文献 (papers) and 定时任务 (reminders). Each can be turned off, and each tool set to
// allow / ask / deny, like a connector's tools. The gateway only keeps the settings; the plugin
// reads them over the agent entry (`GET /v1/agent/plugins`) and enforces them before each call.
//
// A plugin may also list API keys for outside services it calls. Those are not kept here: the
// gateway relays them to the agent's credential store (as with model keys), where the plugin
// reads them; this catalog only says which names a plugin may set.
import type { AgentPlugin, ConnectorTool, CredentialStatus, PluginInfo, PluginKey, ToolPolicy } from '@circle/protocol'
import type { Store } from './store.js'

/** A tool the plugin registers. Names must match the plugin's TOOLS table (circle-plugins). */
interface CatalogTool {
  name: string
  title: string
  description: string
  access: ConnectorTool['access']
  defaultPolicy: ToolPolicy
}

interface CatalogEntry {
  id: string
  name: string
  description: string
  tools: CatalogTool[]
  /** Credential names the plugin reads (e.g. OPENALEX_API_KEY). Must match the plugin. */
  keys: Array<Omit<PluginKey, 'status'>>
}

// The defaults keep what the agent did before plugins had settings: `allow` runs a read tool
// directly and sends a write tool through the Auto review, as it always did. Deleting a reminder
// cannot be undone, so it asks first.
export const PLUGIN_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'papers',
    name: '文献',
    description: '找论文、收进文献库、按页阅读，存阅读笔记和中英对照译文',
    tools: [
      { name: 'papers_search', title: '搜索论文', description: '在 Semantic Scholar、OpenAlex、arXiv 里找论文', access: 'read', defaultPolicy: 'allow' },
      { name: 'papers_read', title: '阅读论文', description: '按页读文献库里的论文', access: 'read', defaultPolicy: 'allow' },
      { name: 'papers_library', title: '查看文献库', description: '列出文献库里的论文、笔记和译文', access: 'read', defaultPolicy: 'allow' },
      { name: 'papers_translation_style', title: '读取翻译规范', description: '翻译前读取你的翻译风格规范', access: 'read', defaultPolicy: 'allow' },
      { name: 'papers_load', title: '收入文献库', description: '下载 PDF 或收下你发来的 PDF，存进文献库', access: 'write', defaultPolicy: 'allow' },
      { name: 'papers_save_note', title: '存阅读笔记', description: '把精读或讨论存成笔记，同名笔记会被替换', access: 'write', defaultPolicy: 'allow' },
      { name: 'papers_save_translation', title: '存译文', description: '把中英对照译文存进文献库', access: 'write', defaultPolicy: 'allow' },
    ],
    keys: [
      {
        name: 'OPENALEX_API_KEY',
        title: 'OpenAlex',
        description: '找论文时多搜一个库：OpenAlex 收录最广，人文社科、专著和书的章节也有。免费申请；不填就跳过 OpenAlex。',
        url: 'https://openalex.org/settings/api',
      },
      {
        name: 'SEMANTIC_SCHOLAR_API_KEY',
        title: 'Semantic Scholar',
        description: '可选：让 Semantic Scholar 的搜索更稳定，不容易被限流。不填也能用。',
        url: 'https://www.semanticscholar.org/product/api#api-key-form',
      },
    ],
  },
  {
    id: 'reminders',
    name: '目标和定时任务',
    description: '目标是你的待办，到点提醒你；定时任务是 Circle 自己到点在后台去做的事',
    tools: [
      { name: 'reminders_list', title: '查看目标和定时任务', description: '列出你的待办和 Circle 的定时任务', access: 'read', defaultPolicy: 'allow' },
      { name: 'reminders_add', title: '添加目标或定时任务', description: '给你加一条待办，或给 Circle 排一个定时任务', access: 'write', defaultPolicy: 'allow' },
      { name: 'reminders_update', title: '修改目标或定时任务', description: '改时间、改内容、改重复或标为完成', access: 'write', defaultPolicy: 'allow' },
      { name: 'reminders_delete', title: '删除目标或定时任务', description: '删掉一条待办或定时任务，删了不能恢复', access: 'delete', defaultPolicy: 'ask' },
    ],
    keys: [],
  },
  {
    id: 'feeds',
    name: '动态',
    description: '按你的兴趣挑新闻和值得一看的东西，放进「动态」；定期根据对话更新你的画像（USER.md）',
    tools: [
      { name: 'feeds_list', title: '查看动态', description: '看最近的动态和你点过赞、隐藏过的', access: 'read', defaultPolicy: 'allow' },
      { name: 'feeds_post', title: '发到动态', description: '把一条新闻或值得留着看的东西放进「动态」', access: 'write', defaultPolicy: 'allow' },
      { name: 'feeds_refresh', title: '刷新动态', description: '现在就按你的兴趣找一轮新内容', access: 'write', defaultPolicy: 'allow' },
    ],
    keys: [],
  },
  {
    id: 'recap',
    name: '回顾',
    description:
      '你不在的时候，Circle 派一个只能读、不能改的 subagent，看看你最近在 GitHub、Notion、Gmail、Hugging Face 上的工作，写一份回顾发到对话里：最近做了什么、有什么要留意、有没有漏掉的事或安全漏洞。只用你设成「允许」的读取工具，一次最多看 12 步',
    tools: [
      { name: 'recap_latest', title: '看上次的回顾', description: '读最近一次回顾的全文', access: 'read', defaultPolicy: 'allow' },
      { name: 'recap_run', title: '现在回顾一次', description: '不等你离开，现在就在后台做一次回顾', access: 'write', defaultPolicy: 'allow' },
    ],
    keys: [],
  },
]

const POLICIES: readonly ToolPolicy[] = ['allow', 'ask', 'deny']

export type PluginErrorCode = 'unknown' | 'invalid'

export class PluginError extends Error {
  constructor(
    readonly code: PluginErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export class Plugins {
  constructor(
    private readonly store: Store,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** Every plugin; `keys` are the agent's key states by name (absent while it is offline). */
  list(keys?: Record<string, CredentialStatus>): PluginInfo[] {
    return PLUGIN_CATALOG.map(entry => this.info(entry, keys))
  }

  /** One plugin's info, with key states. */
  get(id: string, keys?: Record<string, CredentialStatus>): PluginInfo {
    return this.info(this.entry(id), keys)
  }

  /** Every key name any plugin declares, to ask the agent for their states. */
  keyNames(): string[] {
    return PLUGIN_CATALOG.flatMap(entry => entry.keys.map(k => k.name))
  }

  /** Checks that a plugin declares this key, so a device cannot write arbitrary credentials here. */
  checkKey(id: string, name: string): void {
    const entry = this.entry(id)
    if (!entry.keys.some(k => k.name === name)) throw new PluginError('unknown', `${entry.name} 没有 ${name} 这个 key。`)
  }

  /** Turns a plugin on or off; answers its updated info (with `keys`' states, so the answer can replace the whole plugin). */
  setEnabled(id: string, enabled: unknown, keys?: Record<string, CredentialStatus>): PluginInfo {
    const entry = this.entry(id)
    if (typeof enabled !== 'boolean') throw new PluginError('invalid', 'enabled 只能是 true 或 false。')
    this.store.setPluginEnabled(id, enabled)
    this.log(`plugin ${id} ${enabled ? 'on' : 'off'}`)
    return this.info(entry, keys)
  }

  /** Sets how one tool may run (see ToolPolicy); answers the plugin's updated info, like setEnabled. */
  setPolicy(id: string, tool: string, policy: unknown, keys?: Record<string, CredentialStatus>): PluginInfo {
    const entry = this.entry(id)
    const spec = entry.tools.find(t => t.name === tool)
    if (!spec) throw new PluginError('unknown', `${entry.name} 没有 ${tool} 这个工具。`)
    if (!POLICIES.includes(policy as ToolPolicy)) throw new PluginError('invalid', 'policy 只能是 allow、ask 或 deny。')
    this.store.setPluginToolPolicy(id, tool, policy === spec.defaultPolicy ? undefined : (policy as ToolPolicy))
    this.log(`plugin ${id}: ${tool} set to ${policy}`)
    return this.info(entry, keys)
  }

  /** Every plugin's switch and tool policies, for the plugins in the agent. */
  forAgent(): AgentPlugin[] {
    return PLUGIN_CATALOG.map(entry => {
      const info = this.info(entry)
      return { id: info.id, enabled: info.enabled, tools: Object.fromEntries(info.tools.map(t => [t.name, t.policy])) }
    })
  }

  private info(entry: CatalogEntry, keys?: Record<string, CredentialStatus>): PluginInfo {
    const chosen = this.store.pluginToolPolicies(entry.id)
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      enabled: this.store.pluginEnabled(entry.id),
      tools: entry.tools.map(tool => {
        const stored = chosen.get(tool.name) as ToolPolicy | undefined
        return { ...tool, policy: stored && POLICIES.includes(stored) ? stored : tool.defaultPolicy }
      }),
      keys: entry.keys.map(key => (keys?.[key.name] ? { ...key, status: keys[key.name]! } : { ...key })),
    }
  }

  private entry(id: string): CatalogEntry {
    const entry = PLUGIN_CATALOG.find(e => e.id === id)
    if (!entry) throw new PluginError('unknown', `没有 ${id} 这个插件。`)
    return entry
  }
}
