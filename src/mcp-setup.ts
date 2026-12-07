import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SecretsApi } from 'orca/host'
import { getDiscoveryFilePath, getMcpScriptPath } from './ipc'
import { secretKeyForBackend } from './providers'
import { resolveExecutable, spawnWithStdin } from './providers/cli-exec'
import type {
  AgentIntegrationActionResult,
  AgentIntegrationPreview,
  AgentIntegrationTarget,
  AgentSetupInfo,
  AutoSetupSummary,
  SetupStatus
} from './types'

export const SKILL_DIR_NAME = 'orca-agent-advisor'
export const SKILL_MARKER = '<!-- managed-by: orca-agent-advisor -->'

const LEGACY_V010_DESCRIPTION =
  'Consult a stronger read-only second-opinion advisor model on architecture, plans, recurring bugs, or diff reviews.'

const GLOBAL_SKILL_CONTENT = `---
name: ${SKILL_DIR_NAME}
description: ${LEGACY_V010_DESCRIPTION}
---

${SKILL_MARKER}

# Agent Advisor

When invoked via \`/${SKILL_DIR_NAME}\` or when tackling a non-trivial decision, stuck loop, or pre-finish verification:

1. Summarize your current goal, what you already inspected or tried, and the exact question or diff to verify.
2. Call the \`advisor\` MCP tool with \`question\` (and optional \`files\`, \`includeDiff\`, \`includeTerminal\`). Do not copy-paste whole files into \`question\`—pass relative paths in \`files\` so the plugin reads them directly.
3. Treat the advisor's answer as second-opinion guidance: verify assumptions against the codebase and execute edits yourself.
`

export type JsonReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; data: Record<string, unknown> }
  | { kind: 'invalid'; error: string }

export async function readJsonObject(filePath: string): Promise<JsonReadResult> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'invalid', error: err instanceof Error ? err.message : String(err) }
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { kind: 'ok', data: parsed as Record<string, unknown> }
    }
    return { kind: 'invalid', error: 'Top-level JSON value is not an object' }
  } catch (err) {
    return { kind: 'invalid', error: err instanceof Error ? err.message : 'Invalid JSON' }
  }
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  )
  try {
    await fs.writeFile(tmpPath, content, 'utf8')
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

function normalizePathForCompare(p: string): string {
  const normalized = path.normalize(p).replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isOwnMcpScriptPath(candidate: string, mcpScriptPath: string): boolean {
  const normCandidate = normalizePathForCompare(candidate.trim())
  const normOwn = normalizePathForCompare(mcpScriptPath)
  if (!normCandidate) return false
  if (normCandidate === normOwn) return true
  return /(?:^|\/)(?:orca-agent-advisor|orca-adviser-plugin|agent-advisor|aeldi\.agent-advisor|local\.agent-advisor)(?:\/[^/]+)*\/src\/mcp-server\.mjs$/i.test(
    normCandidate
  )
}

export function isOwnMcpEntry(entry: unknown, mcpScriptPath: string): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const rec = entry as Record<string, unknown>
  const parts: string[] = []

  if (typeof rec.command === 'string') {
    parts.push(rec.command)
  } else if (Array.isArray(rec.command)) {
    for (const item of rec.command) {
      if (typeof item === 'string') parts.push(item)
    }
  }
  if (Array.isArray(rec.args)) {
    for (const item of rec.args) {
      if (typeof item === 'string') parts.push(item)
    }
  }

  return parts.some((p) => isOwnMcpScriptPath(p, mcpScriptPath))
}

function extractTomlSection(
  content: string,
  sectionHeader: string
): { start: number; end: number; body: string } | null {
  const escaped = sectionHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`, 'm')
  const match = headerRe.exec(content)
  if (!match || match.index === undefined) return null

  const start = match.index
  const afterHeader = start + match[0].length
  const rest = content.slice(afterHeader)
  const nextSectionRe = /\r?\n\s*\[[^\]]+\]/
  const nextMatch = nextSectionRe.exec(rest)
  const end = nextMatch && nextMatch.index !== undefined ? afterHeader + nextMatch.index : content.length

  return { start, end, body: content.slice(start, end) }
}

function isOwnTomlAdvisorBody(body: string, mcpScriptPath: string): boolean {
  const quotedStrings = body.match(/["']([^"'\r\n]+)["']/g) ?? []
  for (const raw of quotedStrings) {
    const inner = raw.slice(1, -1).replace(/\\\\/g, '\\')
    if (isOwnMcpScriptPath(inner, mcpScriptPath)) return true
  }
  return false
}

export async function inspectTomlAdvisorSection(
  configPath: string,
  mcpScriptPath: string
): Promise<'missing' | 'own' | 'foreign'> {
  let content: string
  try {
    content = await fs.readFile(configPath, 'utf8')
  } catch {
    return 'missing'
  }
  const section = extractTomlSection(content, 'mcp_servers.advisor')
  if (!section) return 'missing'
  return isOwnTomlAdvisorBody(section.body, mcpScriptPath) ? 'own' : 'foreign'
}

export async function removeTomlAdvisorSectionAtomic(
  configPath: string,
  mcpScriptPath: string
): Promise<'removed' | 'missing' | 'foreign'> {
  let content: string
  try {
    content = await fs.readFile(configPath, 'utf8')
  } catch {
    return 'missing'
  }

  let updated = content
  let removedAny = false

  while (true) {
    const section = extractTomlSection(updated, 'mcp_servers.advisor')
    if (!section) break
    if (!isOwnTomlAdvisorBody(section.body, mcpScriptPath)) {
      return removedAny ? 'removed' : 'foreign'
    }
    const before = updated.slice(0, section.start).replace(/[ \t]*\r?\n$/, '')
    const after = updated.slice(section.end).replace(/^\r?\n/, '')
    updated = before && after ? `${before}\n\n${after}` : before || after
    removedAny = true
  }

  if (!removedAny) return 'missing'
  const finalContent = updated.trimEnd() ? `${updated.trimEnd()}\n` : ''
  await writeFileAtomic(configPath, finalContent)
  return 'removed'
}

export function getGlobalSkillPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.agents', 'skills', SKILL_DIR_NAME, 'SKILL.md')
}

async function getSkillPaths(homeDir = os.homedir()): Promise<string[]> {
  const paths = [getGlobalSkillPath(homeDir)]
  const agentBaseDirs = [
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.grok'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.claude')
  ]
  for (const baseDir of agentBaseDirs) {
    if (await fileExists(baseDir)) {
      paths.push(path.join(baseDir, 'skills', SKILL_DIR_NAME, 'SKILL.md'))
    }
  }
  return paths
}

function getLegacySkillPaths(homeDir = os.homedir()): string[] {
  return [
    path.join(homeDir, '.agents', 'skills', 'advisor', 'SKILL.md'),
    path.join(homeDir, '.codex', 'skills', 'advisor', 'SKILL.md'),
    path.join(homeDir, '.grok', 'skills', 'advisor', 'SKILL.md'),
    path.join(homeDir, '.gemini', 'skills', 'advisor', 'SKILL.md'),
    path.join(homeDir, '.claude', 'skills', 'advisor', 'SKILL.md')
  ]
}

async function inspectSkillFile(
  filePath: string,
  allowLegacyMatch = false
): Promise<'missing' | 'own' | 'foreign'> {
  let content: string
  try {
    content = await fs.readFile(filePath, 'utf8')
  } catch {
    return 'missing'
  }
  if (content.includes(SKILL_MARKER)) return 'own'
  if (
    allowLegacyMatch &&
    content.includes('name: advisor') &&
    content.includes(LEGACY_V010_DESCRIPTION)
  ) {
    return 'own'
  }
  return 'foreign'
}

function getOpenCodeConfigCandidates(homeDir = os.homedir()): string[] {
  const candidates = [path.join(homeDir, '.config', 'opencode', 'opencode.json')]
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    if (appData) {
      candidates.push(path.join(appData, 'opencode', 'opencode.json'))
    }
  }
  return candidates
}

async function resolveOpenCodeConfigPath(homeDir = os.homedir()): Promise<string> {
  const candidates = getOpenCodeConfigCandidates(homeDir)
  for (const p of candidates) {
    if (await fileExists(p)) return p
  }
  return candidates[0]
}

async function inspectJsonMcpField(
  configPath: string,
  rootKey: 'mcpServers' | 'mcp',
  mcpScriptPath: string
): Promise<
  | { status: 'missing' }
  | { status: 'own' }
  | { status: 'foreign' }
  | { status: 'invalid'; error: string }
> {
  const readRes = await readJsonObject(configPath)
  if (readRes.kind === 'missing') return { status: 'missing' }
  if (readRes.kind === 'invalid') return { status: 'invalid', error: readRes.error }

  const container = readRes.data[rootKey]
  if (container && typeof container === 'object' && !Array.isArray(container)) {
    const map = container as Record<string, unknown>
    if ('advisor' in map) {
      return isOwnMcpEntry(map.advisor, mcpScriptPath)
        ? { status: 'own' }
        : { status: 'foreign' }
    }
  }
  return { status: 'missing' }
}

export async function addJsonMcpEntrySafe(
  configPath: string,
  rootKey: 'mcpServers' | 'mcp',
  entryValue: Record<string, unknown>,
  mcpScriptPath: string
): Promise<
  | { status: 'written' }
  | { status: 'already_connected' }
  | { status: 'skipped_conflict'; reason: string }
  | { status: 'skipped_invalid'; reason: string }
> {
  const readRes = await readJsonObject(configPath)
  if (readRes.kind === 'invalid') {
    return {
      status: 'skipped_invalid',
      reason: `Skipped ${configPath}: could not parse JSON (${readRes.error}).`
    }
  }

  const base = readRes.kind === 'ok' ? readRes.data : {}
  const existingContainer = base[rootKey]
  if (
    existingContainer !== undefined &&
    (typeof existingContainer !== 'object' ||
      existingContainer === null ||
      Array.isArray(existingContainer))
  ) {
    return {
      status: 'skipped_invalid',
      reason: `Skipped ${configPath}: "${rootKey}" is not a JSON object.`
    }
  }

  const map = (existingContainer as Record<string, unknown> | undefined) ?? {}
  if ('advisor' in map) {
    if (isOwnMcpEntry(map.advisor, mcpScriptPath)) {
      return { status: 'already_connected' }
    }
    return {
      status: 'skipped_conflict',
      reason: `Skipped ${configPath}: existing "advisor" entry belongs to another MCP server.`
    }
  }

  const nextJson = {
    ...base,
    [rootKey]: {
      ...map,
      advisor: entryValue
    }
  }
  await writeFileAtomic(configPath, JSON.stringify(nextJson, null, 2) + '\n')
  return { status: 'written' }
}

export async function removeJsonMcpEntrySafe(
  configPath: string,
  rootKey: 'mcpServers' | 'mcp',
  mcpScriptPath: string
): Promise<
  | { status: 'removed' }
  | { status: 'missing' }
  | { status: 'skipped_foreign'; reason: string }
  | { status: 'skipped_invalid'; reason: string }
> {
  const readRes = await readJsonObject(configPath)
  if (readRes.kind === 'missing') return { status: 'missing' }
  if (readRes.kind === 'invalid') {
    return {
      status: 'skipped_invalid',
      reason: `Skipped ${configPath}: could not parse JSON (${readRes.error}).`
    }
  }

  const existingContainer = readRes.data[rootKey]
  if (!existingContainer || typeof existingContainer !== 'object' || Array.isArray(existingContainer)) {
    return { status: 'missing' }
  }

  const map = { ...(existingContainer as Record<string, unknown>) }
  if (!('advisor' in map)) return { status: 'missing' }
  if (!isOwnMcpEntry(map.advisor, mcpScriptPath)) {
    return {
      status: 'skipped_foreign',
      reason: `Kept ${configPath}: "advisor" entry does not belong to Agent Advisor.`
    }
  }

  delete map.advisor
  const nextJson: Record<string, unknown> = { ...readRes.data, [rootKey]: map }
  await writeFileAtomic(configPath, JSON.stringify(nextJson, null, 2) + '\n')
  return { status: 'removed' }
}

async function checkClaudeStatus(
  mcpScriptPath: string,
  homeDir = os.homedir()
): Promise<{ path: string; status: 'missing' | 'own' | 'foreign' | 'invalid'; error?: string }> {
  const claudeJsonPath = path.join(homeDir, '.claude.json')
  const first = await inspectJsonMcpField(claudeJsonPath, 'mcpServers', mcpScriptPath)
  if (first.status !== 'missing') {
    return {
      path: claudeJsonPath,
      status: first.status,
      ...(first.status === 'invalid' ? { error: first.error } : {})
    }
  }

  const settingsPath = path.join(homeDir, '.claude', 'settings.json')
  const second = await inspectJsonMcpField(settingsPath, 'mcpServers', mcpScriptPath)
  if (second.status !== 'missing') {
    return {
      path: settingsPath,
      status: second.status,
      ...(second.status === 'invalid' ? { error: second.error } : {})
    }
  }

  return { path: claudeJsonPath, status: 'missing' }
}

export async function inspectConnectedSummary(options?: {
  homeDir?: string
  mcpScriptPath?: string
}): Promise<AutoSetupSummary> {
  const preview = await previewAgentSetup({
    homeDir: options?.homeDir,
    mcpScriptPath: options?.mcpScriptPath,
    skipCliLookup: false
  })
  const connectedAgents = preview.targets
    .filter((t) => t.kind === 'mcp' && t.status === 'connected')
    .map((t) => t.label)
  const skillInstalled = preview.targets.some((t) => t.kind === 'skill' && t.status === 'connected')
  return { connectedAgents, skillInstalled }
}

export async function previewAgentSetup(options?: {
  workspacePath?: string | null
  homeDir?: string
  mcpScriptPath?: string
  skipCliLookup?: boolean
}): Promise<AgentIntegrationPreview> {
  const home = options?.homeDir ?? os.homedir()
  const mcpScriptPath = options?.mcpScriptPath ?? getMcpScriptPath()
  const targets: AgentIntegrationTarget[] = []

  const [claudeExec, codexExec, opencodeExec, grokExec] = options?.skipCliLookup
    ? [null, null, null, null]
    : await Promise.all([
        resolveExecutable('claude'),
        resolveExecutable('codex'),
        resolveExecutable('opencode'),
        resolveExecutable('grok')
      ])

  // 1. Claude Code
  if (claudeExec || (await fileExists(path.join(home, '.claude.json')))) {
    const st = await checkClaudeStatus(mcpScriptPath, home)
    targets.push({
      id: 'claude',
      label: 'Claude Code',
      kind: 'mcp',
      filePath: st.path,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON (${st.error ?? 'parse error'}) — will skip`
              : 'Will add advisor MCP entry'
    })
  }

  // 2. Codex CLI
  const codexToml = path.join(home, '.codex', 'config.toml')
  if (codexExec || (await fileExists(codexToml))) {
    const st = await inspectTomlAdvisorSection(codexToml, mcpScriptPath)
    targets.push({
      id: 'codex',
      label: 'Codex CLI',
      kind: 'mcp',
      filePath: codexToml,
      status: st === 'own' ? 'connected' : st === 'foreign' ? 'conflict' : 'ready',
      detail:
        st === 'own'
          ? 'Connected'
          : st === 'foreign'
            ? 'Existing [mcp_servers.advisor] belongs to another server (will skip)'
            : 'Will add [mcp_servers.advisor]'
    })
  }

  // 3. OpenCode
  const opencodePath = await resolveOpenCodeConfigPath(home)
  if (opencodeExec || (await fileExists(opencodePath))) {
    const st = await inspectJsonMcpField(opencodePath, 'mcp', mcpScriptPath)
    targets.push({
      id: 'opencode',
      label: 'OpenCode',
      kind: 'mcp',
      filePath: opencodePath,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON (${st.error}) — will skip`
              : 'Will add mcp.advisor entry'
    })
  }

  // 4. Grok
  const grokDir = path.join(home, '.grok')
  const grokToml = path.join(grokDir, 'config.toml')
  if (grokExec || (await fileExists(grokDir))) {
    const st = await inspectTomlAdvisorSection(grokToml, mcpScriptPath)
    targets.push({
      id: 'grok',
      label: 'Grok',
      kind: 'mcp',
      filePath: grokToml,
      status: st === 'own' ? 'connected' : st === 'foreign' ? 'conflict' : 'ready',
      detail:
        st === 'own'
          ? 'Connected'
          : st === 'foreign'
            ? 'Existing [mcp_servers.advisor] belongs to another server (will skip)'
            : 'Will add [mcp_servers.advisor]'
    })
  }

  // 5. Gemini CLI
  const geminiSettings = path.join(home, '.gemini', 'settings.json')
  if (await fileExists(geminiSettings)) {
    const st = await inspectJsonMcpField(geminiSettings, 'mcpServers', mcpScriptPath)
    targets.push({
      id: 'gemini',
      label: 'Gemini CLI',
      kind: 'mcp',
      filePath: geminiSettings,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON (${st.error}) — will skip`
              : 'Will add mcpServers.advisor'
    })
  }

  // 6. Antigravity
  const agDir = path.join(home, '.gemini', 'antigravity')
  const agConfig = path.join(agDir, 'mcp_config.json')
  if (await fileExists(agDir)) {
    const st = await inspectJsonMcpField(agConfig, 'mcpServers', mcpScriptPath)
    targets.push({
      id: 'antigravity',
      label: 'Antigravity',
      kind: 'mcp',
      filePath: agConfig,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON (${st.error}) — will skip`
              : 'Will add mcpServers.advisor'
    })
  }

  // 7. Cline CLI
  const clineDir = path.join(home, '.cline', 'data', 'settings')
  const clineConfig = path.join(clineDir, 'cline_mcp_settings.json')
  if (await fileExists(clineDir)) {
    const st = await inspectJsonMcpField(clineConfig, 'mcpServers', mcpScriptPath)
    targets.push({
      id: 'cline',
      label: 'Cline',
      kind: 'mcp',
      filePath: clineConfig,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON (${st.error}) — will skip`
              : 'Will add mcpServers.advisor'
    })
  }

  // 8. Kilocode
  const kiloDir = path.join(home, '.config', 'kilo')
  if (await fileExists(kiloDir)) {
    const candidates = [path.join(kiloDir, 'kilo.json'), path.join(kiloDir, 'kilo.jsonc')]
    let kiloPath = candidates[0]
    for (const c of candidates) {
      if (await fileExists(c)) {
        kiloPath = c
        break
      }
    }
    const st = await inspectJsonMcpField(kiloPath, 'mcp', mcpScriptPath)
    targets.push({
      id: 'kilo',
      label: 'Kilocode',
      kind: 'mcp',
      filePath: kiloPath,
      status:
        st.status === 'own'
          ? 'connected'
          : st.status === 'foreign'
            ? 'conflict'
            : st.status === 'invalid'
              ? 'invalid_config'
              : 'ready',
      detail:
        st.status === 'own'
          ? 'Connected'
          : st.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server (will skip)'
            : st.status === 'invalid'
              ? `Invalid JSON / JSONC comments (${st.error}) — will skip`
              : 'Will add mcp.advisor'
    })
  }

  // 9. Namespaced /orca-agent-advisor skill files
  const skillPaths = await getSkillPaths(home)
  for (const sp of skillPaths) {
    const st = await inspectSkillFile(sp, false)
    targets.push({
      id: `skill:${sp}`,
      label: `Skill /${SKILL_DIR_NAME}`,
      kind: 'skill',
      filePath: sp,
      status: st === 'own' ? 'connected' : st === 'foreign' ? 'conflict' : 'ready',
      detail:
        st === 'own'
          ? 'Installed'
          : st === 'foreign'
            ? 'Existing SKILL.md was not created by this plugin (will skip)'
            : `Will write ${SKILL_DIR_NAME}/SKILL.md`
    })
  }

  const connectedCount = targets.filter((t) => t.status === 'connected').length
  const pendingCount = targets.filter((t) => t.status === 'ready').length
  return { targets, connectedCount, pendingCount }
}

export async function getSetupStatus(params: {
  workspacePath: string | null
  secrets: SecretsApi
  secretsProtection?: 'os-keyring' | 'unavailable'
  ipcRunning: boolean
  ipcPort: number | null
}): Promise<SetupStatus> {
  const mcpScriptPath = getMcpScriptPath()
  const ipcFile = getDiscoveryFilePath()
  const skillPath = getGlobalSkillPath()

  const [
    claudeExec,
    codexExec,
    opencodeExec,
    claudeSt,
    codexSt,
    opencodePath,
    skillSt,
    openrouterKey,
    anthropicKey,
    openaiKey
  ] = await Promise.all([
    resolveExecutable('claude'),
    resolveExecutable('codex'),
    resolveExecutable('opencode'),
    checkClaudeStatus(mcpScriptPath),
    inspectTomlAdvisorSection(path.join(os.homedir(), '.codex', 'config.toml'), mcpScriptPath),
    resolveOpenCodeConfigPath(),
    inspectSkillFile(skillPath, false),
    params.secrets.get(secretKeyForBackend('openrouter')).catch(() => null),
    params.secrets.get(secretKeyForBackend('anthropic')).catch(() => null),
    params.secrets.get(secretKeyForBackend('openai')).catch(() => null)
  ])

  const opencodeSt = await inspectJsonMcpField(opencodePath, 'mcp', mcpScriptPath)

  let workspaceMcpConfigured = false
  let workspaceMcpPath: string | null = null
  if (params.workspacePath) {
    workspaceMcpPath = path.join(params.workspacePath, '.mcp.json')
    const wsSt = await inspectJsonMcpField(workspaceMcpPath, 'mcpServers', mcpScriptPath)
    workspaceMcpConfigured = wsSt.status === 'own'
  }

  const agents: AgentSetupInfo[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      installed: Boolean(claudeExec),
      commandPath: claudeExec?.displayPath ?? null,
      mcpConfigured: claudeSt.status === 'own',
      detail: claudeExec
        ? claudeSt.status === 'own'
          ? 'Registered in user MCP config'
          : claudeSt.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server'
            : 'CLI detected; ready to register'
        : 'CLI not found on PATH'
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      installed: Boolean(codexExec),
      commandPath: codexExec?.displayPath ?? null,
      mcpConfigured: codexSt === 'own',
      detail: codexExec
        ? codexSt === 'own'
          ? 'Registered in ~/.codex/config.toml'
          : codexSt === 'foreign'
            ? 'Existing [mcp_servers.advisor] belongs to another server'
            : 'CLI detected; ready to register'
        : 'CLI not found on PATH'
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      installed: Boolean(opencodeExec),
      commandPath: opencodeExec?.displayPath ?? null,
      mcpConfigured: opencodeSt.status === 'own',
      detail: opencodeExec
        ? opencodeSt.status === 'own'
          ? 'Registered in opencode.json'
          : opencodeSt.status === 'foreign'
            ? 'Existing "advisor" entry belongs to another server'
            : opencodeSt.status === 'invalid'
              ? `Could not parse ${opencodePath}`
              : 'CLI detected; ready to register'
        : 'CLI not found on PATH'
    }
  ]

  const manualSnippetJson = JSON.stringify(
    {
      mcpServers: {
        advisor: {
          command: 'node',
          args: [mcpScriptPath]
        }
      }
    },
    null,
    2
  )

  return {
    ipcRunning: params.ipcRunning,
    ipcPort: params.ipcPort,
    ipcFile,
    mcpScriptPath,
    secretsProtection: params.secretsProtection ?? 'os-keyring',
    savedKeys: {
      openrouter: Boolean(openrouterKey),
      anthropic: Boolean(anthropicKey),
      openai: Boolean(openaiKey)
    },
    agents,
    workspaceMcpJson: {
      path: workspaceMcpPath,
      configured: workspaceMcpConfigured
    },
    globalSkill: {
      path: skillPath,
      installed: skillSt === 'own'
    },
    manualSnippetJson
  }
}

export async function installMcpTarget(
  target: 'claude' | 'codex' | 'opencode' | 'workspace-mcp-json',
  workspacePath: string | null,
  options?: { homeDir?: string; mcpScriptPath?: string }
): Promise<{ ok: boolean; message: string }> {
  const home = options?.homeDir ?? os.homedir()
  const mcpScriptPath = options?.mcpScriptPath ?? getMcpScriptPath()

  if (target === 'claude') {
    const existing = await checkClaudeStatus(mcpScriptPath, home)
    if (existing.status === 'foreign') {
      return {
        ok: false,
        message: `Skipped Claude Code: existing "advisor" entry in ${existing.path} belongs to another server.`
      }
    }
    if (existing.status === 'invalid') {
      return {
        ok: false,
        message: `Skipped Claude Code: could not parse ${existing.path} (${existing.error ?? 'invalid JSON'}).`
      }
    }
    if (existing.status === 'own') {
      return { ok: true, message: 'Claude Code is already connected.' }
    }

    const execSpec = await resolveExecutable('claude')
    if (!execSpec) {
      return { ok: false, message: 'Claude CLI not found on PATH.' }
    }
    const res = await spawnWithStdin(
      execSpec,
      ['mcp', 'add', '--scope', 'user', 'advisor', '--', 'node', mcpScriptPath],
      '',
      { timeoutMs: 20_000, stripElectronRunAsNode: true }
    )
    if (res.code !== 0) {
      return {
        ok: false,
        message: res.stderr.trim() || res.stdout.trim() || `claude mcp add exited with ${res.code}`
      }
    }
    return { ok: true, message: 'Registered "advisor" MCP server in Claude Code (user scope).' }
  }

  if (target === 'codex') {
    const codexToml = path.join(home, '.codex', 'config.toml')
    const existing = await inspectTomlAdvisorSection(codexToml, mcpScriptPath)
    if (existing === 'foreign') {
      return {
        ok: false,
        message: `Skipped Codex CLI: existing [mcp_servers.advisor] in ${codexToml} belongs to another server.`
      }
    }
    if (existing === 'own') {
      return { ok: true, message: 'Codex CLI is already connected.' }
    }

    const execSpec = await resolveExecutable('codex')
    if (!execSpec) {
      return { ok: false, message: 'Codex CLI not found on PATH.' }
    }
    const res = await spawnWithStdin(
      execSpec,
      ['mcp', 'add', 'advisor', '--', 'node', mcpScriptPath],
      '',
      { timeoutMs: 20_000, stripElectronRunAsNode: true }
    )
    if (res.code !== 0) {
      return {
        ok: false,
        message: res.stderr.trim() || res.stdout.trim() || `codex mcp add exited with ${res.code}`
      }
    }
    return { ok: true, message: 'Registered "advisor" MCP server in Codex CLI.' }
  }

  if (target === 'opencode') {
    const configPath = await resolveOpenCodeConfigPath(home)
    const res = await addJsonMcpEntrySafe(
      configPath,
      'mcp',
      {
        type: 'local',
        command: ['node', mcpScriptPath],
        enabled: true
      },
      mcpScriptPath
    )
    if (res.status === 'written') {
      return { ok: true, message: `Updated ${configPath} with "advisor" MCP server.` }
    }
    if (res.status === 'already_connected') {
      return { ok: true, message: `OpenCode (${configPath}) is already connected.` }
    }
    return { ok: false, message: res.reason }
  }

  if (!workspacePath) {
    return { ok: false, message: 'No active workspace selected.' }
  }

  const mcpJsonPath = path.join(workspacePath, '.mcp.json')
  const res = await addJsonMcpEntrySafe(
    mcpJsonPath,
    'mcpServers',
    { command: 'node', args: [mcpScriptPath] },
    mcpScriptPath
  )
  if (res.status === 'written') {
    return { ok: true, message: `Wrote "advisor" MCP entry to ${mcpJsonPath}.` }
  }
  if (res.status === 'already_connected') {
    return { ok: true, message: `${mcpJsonPath} is already connected.` }
  }
  return { ok: false, message: res.reason }
}

export async function installGlobalSkill(options?: {
  homeDir?: string
}): Promise<{ ok: boolean; path: string; written: string[]; skipped: string[]; message: string }> {
  const home = options?.homeDir ?? os.homedir()
  const skillPaths = await getSkillPaths(home)
  const written: string[] = []
  const skipped: string[] = []

  for (const sp of skillPaths) {
    const st = await inspectSkillFile(sp, false)
    if (st === 'foreign') {
      skipped.push(`Skipped ${sp}: existing SKILL.md was not created by Agent Advisor.`)
      continue
    }
    await writeFileAtomic(sp, GLOBAL_SKILL_CONTENT)
    written.push(sp)
  }

  const primary = getGlobalSkillPath(home)
  return {
    ok: written.length > 0 || skipped.length === 0,
    path: primary,
    written,
    skipped,
    message:
      written.length > 0
        ? `Installed /${SKILL_DIR_NAME} skill (${written.length} location(s)).`
        : skipped[0] ?? 'No skill files written.'
  }
}

async function connectGrokMcp(
  mcpScriptPath: string,
  homeDir: string,
  options?: { skipCliLookup?: boolean; log?: (msg: string) => void }
): Promise<'written' | 'already_connected' | 'skipped_conflict' | 'not_installed'> {
  const grokDir = path.join(homeDir, '.grok')
  const configPath = path.join(grokDir, 'config.toml')
  const existing = await inspectTomlAdvisorSection(configPath, mcpScriptPath)
  if (existing === 'own') return 'already_connected'
  if (existing === 'foreign') return 'skipped_conflict'

  const useCli = !options?.skipCliLookup && homeDir === os.homedir()
  const execSpec = useCli ? await resolveExecutable('grok') : null
  if (!execSpec && !(await fileExists(grokDir))) return 'not_installed'

  if (execSpec) {
    const res = await spawnWithStdin(
      execSpec,
      ['mcp', 'add', '--scope', 'user', 'advisor', '--', 'node', mcpScriptPath],
      '',
      { timeoutMs: 20_000, stripElectronRunAsNode: true }
    )
    if (res.code === 0 || (await inspectTomlAdvisorSection(configPath, mcpScriptPath)) === 'own') {
      options?.log?.('Registered advisor MCP in Grok via `grok mcp add`')
      return 'written'
    }
    options?.log?.(`grok mcp add failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`)
  }

  if (
    (await fileExists(configPath)) &&
    (await inspectTomlAdvisorSection(configPath, mcpScriptPath)) === 'missing'
  ) {
    const existingToml = await fs.readFile(configPath, 'utf8')
    const escapedScript = mcpScriptPath.replace(/\\/g, '\\\\')
    const separator = existingToml.endsWith('\n') ? '\n' : '\n\n'
    const nextToml = `${existingToml}${separator}[mcp_servers.advisor]\ncommand = "node"\nargs = ["${escapedScript}"]\nenabled = true\n`
    await writeFileAtomic(configPath, nextToml)
    options?.log?.('Registered advisor MCP in ~/.grok/config.toml')
    return 'written'
  }
  return 'not_installed'
}

export async function connectAllAgents(options?: {
  workspacePath?: string | null
  homeDir?: string
  mcpScriptPath?: string
  skipCliLookup?: boolean
  log?: (msg: string) => void
}): Promise<AgentIntegrationActionResult> {
  const home = options?.homeDir ?? os.homedir()
  const mcpScriptPath = options?.mcpScriptPath ?? getMcpScriptPath()
  const log = options?.log

  const changed: string[] = []
  const skipped: string[] = []
  const errors: string[] = []

  // 1. Namespaced /orca-agent-advisor skill files
  try {
    const skillRes = await installGlobalSkill({ homeDir: home })
    if (skillRes.written.length > 0) {
      changed.push(`/${SKILL_DIR_NAME} skill (${skillRes.written.length})`)
    }
    skipped.push(...skillRes.skipped)
  } catch (err) {
    errors.push(`Skill: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 2. Claude & Codex (only when CLI is available and not skipCliLookup)
  if (!options?.skipCliLookup) {
    for (const cliTarget of [
      { id: 'claude' as const, label: 'Claude Code' },
      { id: 'codex' as const, label: 'Codex CLI' }
    ]) {
      try {
        const exec = await resolveExecutable(cliTarget.id)
        if (!exec) continue
        const res = await installMcpTarget(cliTarget.id, null, { homeDir: home, mcpScriptPath })
        if (res.ok) {
          if (!res.message.includes('already connected')) {
            changed.push(cliTarget.label)
          }
        } else if (res.message.startsWith('Skipped')) {
          skipped.push(res.message)
        } else {
          errors.push(`${cliTarget.label}: ${res.message}`)
        }
      } catch (err) {
        errors.push(`${cliTarget.label}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  // 3. OpenCode
  try {
    const opencodePath = await resolveOpenCodeConfigPath(home)
    const opencodeExec = options?.skipCliLookup ? null : await resolveExecutable('opencode')
    if (opencodeExec || (await fileExists(opencodePath))) {
      const res = await addJsonMcpEntrySafe(
        opencodePath,
        'mcp',
        { type: 'local', command: ['node', mcpScriptPath], enabled: true },
        mcpScriptPath
      )
      if (res.status === 'written') changed.push('OpenCode')
      else if (res.status === 'skipped_conflict' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    }
  } catch (err) {
    errors.push(`OpenCode: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 4. Grok
  try {
    if (!options?.skipCliLookup || (await fileExists(path.join(home, '.grok', 'config.toml')))) {
      const st = await connectGrokMcp(mcpScriptPath, home, {
        skipCliLookup: options?.skipCliLookup,
        log
      })
      if (st === 'written') changed.push('Grok')
      else if (st === 'skipped_conflict') {
        skipped.push('Skipped Grok: existing [mcp_servers.advisor] belongs to another server.')
      }
    }
  } catch (err) {
    errors.push(`Grok: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 5. Gemini CLI
  try {
    const geminiSettings = path.join(home, '.gemini', 'settings.json')
    if (await fileExists(geminiSettings)) {
      const res = await addJsonMcpEntrySafe(
        geminiSettings,
        'mcpServers',
        { command: 'node', args: [mcpScriptPath] },
        mcpScriptPath
      )
      if (res.status === 'written') changed.push('Gemini CLI')
      else if (res.status === 'skipped_conflict' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    }
  } catch (err) {
    errors.push(`Gemini CLI: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 6. Antigravity
  try {
    const agDir = path.join(home, '.gemini', 'antigravity')
    if (await fileExists(agDir)) {
      const res = await addJsonMcpEntrySafe(
        path.join(agDir, 'mcp_config.json'),
        'mcpServers',
        { command: 'node', args: [mcpScriptPath] },
        mcpScriptPath
      )
      if (res.status === 'written') changed.push('Antigravity')
      else if (res.status === 'skipped_conflict' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    }
  } catch (err) {
    errors.push(`Antigravity: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 7. Cline CLI
  try {
    const clineDir = path.join(home, '.cline', 'data', 'settings')
    if (await fileExists(clineDir)) {
      const res = await addJsonMcpEntrySafe(
        path.join(clineDir, 'cline_mcp_settings.json'),
        'mcpServers',
        { command: 'node', args: [mcpScriptPath] },
        mcpScriptPath
      )
      if (res.status === 'written') changed.push('Cline')
      else if (res.status === 'skipped_conflict' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    }
  } catch (err) {
    errors.push(`Cline: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 8. Kilocode
  try {
    const kiloDir = path.join(home, '.config', 'kilo')
    if (await fileExists(kiloDir)) {
      const candidates = [path.join(kiloDir, 'kilo.json'), path.join(kiloDir, 'kilo.jsonc')]
      let kiloPath = candidates[0]
      for (const c of candidates) {
        if (await fileExists(c)) {
          kiloPath = c
          break
        }
      }
      const res = await addJsonMcpEntrySafe(
        kiloPath,
        'mcp',
        { type: 'local', command: ['node', mcpScriptPath], enabled: true },
        mcpScriptPath
      )
      if (res.status === 'written') changed.push('Kilocode')
      else if (res.status === 'skipped_conflict' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    }
  } catch (err) {
    errors.push(`Kilocode: ${err instanceof Error ? err.message : String(err)}`)
  }

  const summaryParts: string[] = []
  if (changed.length > 0) summaryParts.push(`Connected: ${changed.join(', ')}`)
  if (skipped.length > 0) summaryParts.push(`Skipped ${skipped.length} item(s)`)
  if (errors.length > 0) summaryParts.push(`Errors: ${errors.length}`)
  if (summaryParts.length === 0) summaryParts.push('All detected agents are already connected.')

  const message =
    skipped.length > 0
      ? `${summaryParts.join(' · ')} — ${skipped[0]}`
      : errors.length > 0
        ? `${summaryParts.join(' · ')} — ${errors[0]}`
        : summaryParts.join(' · ')

  log?.(`connectAllAgents -> ${message}`)
  return {
    ok: errors.length === 0,
    changed,
    skipped,
    errors,
    message
  }
}

async function tryRemoveEmptyDir(dirPath: string): Promise<void> {
  try {
    const entries = await fs.readdir(dirPath)
    if (entries.length === 0) {
      await fs.rmdir(dirPath)
    }
  } catch {
    // ignore
  }
}

export async function disconnectAllAgents(options?: {
  workspacePath?: string | null
  homeDir?: string
  mcpScriptPath?: string
  skipCliLookup?: boolean
  log?: (msg: string) => void
}): Promise<AgentIntegrationActionResult> {
  const home = options?.homeDir ?? os.homedir()
  const mcpScriptPath = options?.mcpScriptPath ?? getMcpScriptPath()
  const log = options?.log

  const changed: string[] = []
  const skipped: string[] = []
  const errors: string[] = []

  // 1. Claude Code (~/.claude.json and ~/.claude/settings.json)
  for (const claudePath of [
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'settings.json')
  ]) {
    try {
      const res = await removeJsonMcpEntrySafe(claudePath, 'mcpServers', mcpScriptPath)
      if (res.status === 'removed') changed.push('Claude Code')
      else if (res.status === 'skipped_foreign' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    } catch (err) {
      errors.push(`Claude Code: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 2. Codex CLI (~/.codex/config.toml)
  try {
    const codexToml = path.join(home, '.codex', 'config.toml')
    const st = await removeTomlAdvisorSectionAtomic(codexToml, mcpScriptPath)
    if (st === 'removed') changed.push('Codex CLI')
    else if (st === 'foreign') {
      skipped.push(`Kept ${codexToml}: [mcp_servers.advisor] does not belong to Agent Advisor.`)
    }
  } catch (err) {
    errors.push(`Codex CLI: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 3. Grok (~/.grok/config.toml)
  try {
    const grokToml = path.join(home, '.grok', 'config.toml')
    const st = await removeTomlAdvisorSectionAtomic(grokToml, mcpScriptPath)
    if (st === 'removed') changed.push('Grok')
    else if (st === 'foreign') {
      skipped.push(`Kept ${grokToml}: [mcp_servers.advisor] does not belong to Agent Advisor.`)
    }
  } catch (err) {
    errors.push(`Grok: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 4. OpenCode
  for (const ocPath of getOpenCodeConfigCandidates(home)) {
    try {
      const res = await removeJsonMcpEntrySafe(ocPath, 'mcp', mcpScriptPath)
      if (res.status === 'removed') changed.push('OpenCode')
      else if (res.status === 'skipped_foreign' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    } catch (err) {
      errors.push(`OpenCode: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 5. Gemini CLI, Antigravity, Cline, optional workspace .mcp.json
  const jsonMcpServerTargets: { label: string; filePath: string }[] = [
    { label: 'Gemini CLI', filePath: path.join(home, '.gemini', 'settings.json') },
    { label: 'Antigravity', filePath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json') },
    { label: 'Cline', filePath: path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json') }
  ]
  if (options?.workspacePath) {
    jsonMcpServerTargets.push({
      label: '.mcp.json',
      filePath: path.join(options.workspacePath, '.mcp.json')
    })
  }
  for (const t of jsonMcpServerTargets) {
    try {
      const res = await removeJsonMcpEntrySafe(t.filePath, 'mcpServers', mcpScriptPath)
      if (res.status === 'removed') changed.push(t.label)
      else if (res.status === 'skipped_foreign' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    } catch (err) {
      errors.push(`${t.label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 6. Kilocode
  for (const kiloPath of [
    path.join(home, '.config', 'kilo', 'kilo.json'),
    path.join(home, '.config', 'kilo', 'kilo.jsonc')
  ]) {
    try {
      const res = await removeJsonMcpEntrySafe(kiloPath, 'mcp', mcpScriptPath)
      if (res.status === 'removed') changed.push('Kilocode')
      else if (res.status === 'skipped_foreign' || res.status === 'skipped_invalid') {
        skipped.push(res.reason)
      }
    } catch (err) {
      errors.push(`Kilocode: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 7. Owned SKILL.md copies (namespaced + v0.1.0 legacy exact matches only)
  const ownedSkillCandidates = [
    ...(await getSkillPaths(home)).map((p) => ({ path: p, legacy: false })),
    ...getLegacySkillPaths(home).map((p) => ({ path: p, legacy: true }))
  ]
  let removedSkills = 0
  for (const item of ownedSkillCandidates) {
    try {
      const st = await inspectSkillFile(item.path, item.legacy)
      if (st === 'own') {
        await fs.unlink(item.path)
        await tryRemoveEmptyDir(path.dirname(item.path))
        removedSkills++
      } else if (st === 'foreign' && !item.legacy) {
        skipped.push(`Kept ${item.path}: not created by Agent Advisor.`)
      }
    } catch (err) {
      errors.push(`Skill ${item.path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (removedSkills > 0) {
    changed.push(`SKILL.md (${removedSkills})`)
  }

  const uniqueChanged = [...new Set(changed)]
  const message =
    uniqueChanged.length > 0
      ? `Disconnected: ${uniqueChanged.join(', ')}.${skipped.length > 0 ? ` Skipped ${skipped.length} non-plugin item(s).` : ''}`
      : skipped.length > 0
        ? `Nothing removed. ${skipped[0]}`
        : 'No Agent Advisor registrations found.'

  log?.(`disconnectAllAgents -> ${message}`)
  return {
    ok: errors.length === 0,
    changed: uniqueChanged,
    skipped,
    errors,
    message
  }
}
