// Plugins: the user's settings for the Circle dsh plugins in the agent (circle-plugins) that need no
// account, such as 文献 (papers) and 日程 (reminders). Each can be turned off, and each tool set to
// allow / ask / deny, like a connector's tools. The gateway only keeps the settings; the plugin
// reads them over the agent entry (`GET /v1/agent/plugins`) and enforces them before each call.
import type { AgentPlugin, ConnectorTool, PluginInfo, ToolPolicy } from '@circle/protocol'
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
  },
  {
    id: 'reminders',
    name: '日程',
    description: '帮你记提醒事项，到点提醒你',
    tools: [
      { name: 'reminders_list', title: '查看日程', description: '列出你的提醒事项', access: 'read', defaultPolicy: 'allow' },
      { name: 'reminders_add', title: '添加日程', description: '新建一条提醒事项', access: 'write', defaultPolicy: 'allow' },
      { name: 'reminders_update', title: '修改日程', description: '改时间、改内容或标为完成', access: 'write', defaultPolicy: 'allow' },
      { name: 'reminders_delete', title: '删除日程', description: '删掉一条提醒事项，删了不能恢复', access: 'delete', defaultPolicy: 'ask' },
    ],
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

  list(): PluginInfo[] {
    return PLUGIN_CATALOG.map(entry => this.info(entry))
  }

  /** Turns a plugin on or off; answers its updated info. */
  setEnabled(id: string, enabled: unknown): PluginInfo {
    const entry = this.entry(id)
    if (typeof enabled !== 'boolean') throw new PluginError('invalid', 'enabled 只能是 true 或 false。')
    this.store.setPluginEnabled(id, enabled)
    this.log(`plugin ${id} ${enabled ? 'on' : 'off'}`)
    return this.info(entry)
  }

  /** Sets how one tool may run (see ToolPolicy); answers the plugin's updated info. */
  setPolicy(id: string, tool: string, policy: unknown): PluginInfo {
    const entry = this.entry(id)
    const spec = entry.tools.find(t => t.name === tool)
    if (!spec) throw new PluginError('unknown', `${entry.name} 没有 ${tool} 这个工具。`)
    if (!POLICIES.includes(policy as ToolPolicy)) throw new PluginError('invalid', 'policy 只能是 allow、ask 或 deny。')
    this.store.setPluginToolPolicy(id, tool, policy === spec.defaultPolicy ? undefined : (policy as ToolPolicy))
    this.log(`plugin ${id}: ${tool} set to ${policy}`)
    return this.info(entry)
  }

  /** Every plugin's switch and tool policies, for the plugins in the agent. */
  forAgent(): AgentPlugin[] {
    return PLUGIN_CATALOG.map(entry => {
      const info = this.info(entry)
      return { id: info.id, enabled: info.enabled, tools: Object.fromEntries(info.tools.map(t => [t.name, t.policy])) }
    })
  }

  private info(entry: CatalogEntry): PluginInfo {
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
    }
  }

  private entry(id: string): CatalogEntry {
    const entry = PLUGIN_CATALOG.find(e => e.id === id)
    if (!entry) throw new PluginError('unknown', `没有 ${id} 这个插件。`)
    return entry
  }
}
