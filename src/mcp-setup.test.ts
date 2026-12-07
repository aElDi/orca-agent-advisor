import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import {
  SKILL_DIR_NAME,
  SKILL_MARKER,
  connectAllAgents,
  disconnectAllAgents,
  previewAgentSetup
} from './mcp-setup'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('mcp-setup safety, conflict protection, and disconnect', () => {
  test('never overwrites invalid JSON/JSONC, foreign advisor MCP entries, or foreign skills', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-advisor-setup-safe-'))
    tempDirs.push(home)
    const ownScript = path.join(home, 'plugins', 'agent-advisor', 'src', 'mcp-server.mjs')

    // 1. OpenCode config with JSONC comments (invalid strict JSON)
    const opencodePath = path.join(home, '.config', 'opencode', 'opencode.json')
    await fs.mkdir(path.dirname(opencodePath), { recursive: true })
    const rawJsonc = '{\n  // user comment\n  "theme": "dark"\n}\n'
    await fs.writeFile(opencodePath, rawJsonc, 'utf8')

    // 2. Gemini settings with a FOREIGN "advisor" MCP server
    const geminiPath = path.join(home, '.gemini', 'settings.json')
    await fs.mkdir(path.dirname(geminiPath), { recursive: true })
    const foreignGemini = JSON.stringify(
      {
        theme: 'dark',
        mcpServers: {
          advisor: { command: 'python', args: ['/custom/other-advisor.py'] },
          other: { command: 'node', args: ['other.js'] }
        }
      },
      null,
      2
    )
    await fs.writeFile(geminiPath, foreignGemini, 'utf8')

    // 3. Grok config.toml with a FOREIGN [mcp_servers.advisor]
    const grokPath = path.join(home, '.grok', 'config.toml')
    await fs.mkdir(path.dirname(grokPath), { recursive: true })
    const foreignGrokToml =
      '[models]\ndefault = "grok-4.7"\n\n[mcp_servers.advisor]\ncommand = "python"\nargs = ["my-other-server.py"]\n'
    await fs.writeFile(grokPath, foreignGrokToml, 'utf8')

    // 4. User's own unrelated skills/advisor/SKILL.md and foreign skills/orca-agent-advisor/SKILL.md
    const userAdvisorSkill = path.join(home, '.agents', 'skills', 'advisor', 'SKILL.md')
    await fs.mkdir(path.dirname(userAdvisorSkill), { recursive: true })
    await fs.writeFile(userAdvisorSkill, '# My personal advisor skill\n', 'utf8')

    const foreignNamespacedSkill = path.join(
      home,
      '.agents',
      'skills',
      SKILL_DIR_NAME,
      'SKILL.md'
    )
    await fs.mkdir(path.dirname(foreignNamespacedSkill), { recursive: true })
    await fs.writeFile(foreignNamespacedSkill, '# Custom unmanaged skill\n', 'utf8')

    // Preview must report invalid_config and conflict accurately without modifying any file
    const preview = await previewAgentSetup({
      homeDir: home,
      mcpScriptPath: ownScript,
      skipCliLookup: true
    })
    assert.equal(preview.targets.find((t) => t.id === 'opencode')?.status, 'invalid_config')
    assert.equal(preview.targets.find((t) => t.id === 'gemini')?.status, 'conflict')
    assert.equal(preview.targets.find((t) => t.id === 'grok')?.status, 'conflict')
    assert.equal(
      preview.targets.find((t) => t.filePath === foreignNamespacedSkill)?.status,
      'conflict'
    )

    // Connect must skip all invalid / foreign items and leave every file untouched
    const connectRes = await connectAllAgents({
      homeDir: home,
      mcpScriptPath: ownScript,
      skipCliLookup: true
    })
    assert.ok(connectRes.skipped.length >= 4)
    assert.equal(await fs.readFile(opencodePath, 'utf8'), rawJsonc)
    assert.equal(await fs.readFile(geminiPath, 'utf8'), foreignGemini)
    assert.equal(await fs.readFile(grokPath, 'utf8'), foreignGrokToml)
    assert.equal(await fs.readFile(userAdvisorSkill, 'utf8'), '# My personal advisor skill\n')
    assert.equal(await fs.readFile(foreignNamespacedSkill, 'utf8'), '# Custom unmanaged skill\n')

    // Disconnect must ALSO never remove foreign MCP entries, invalid JSON, or foreign skills
    await disconnectAllAgents({
      homeDir: home,
      mcpScriptPath: ownScript,
      skipCliLookup: true
    })
    assert.equal(await fs.readFile(opencodePath, 'utf8'), rawJsonc)
    assert.equal(await fs.readFile(geminiPath, 'utf8'), foreignGemini)
    assert.equal(await fs.readFile(grokPath, 'utf8'), foreignGrokToml)
    assert.equal(await fs.readFile(userAdvisorSkill, 'utf8'), '# My personal advisor skill\n')
    assert.equal(await fs.readFile(foreignNamespacedSkill, 'utf8'), '# Custom unmanaged skill\n')
  })

  test('connectAllAgents and disconnectAllAgents cleanly add and remove only own entries', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-advisor-setup-rt-'))
    tempDirs.push(home)
    const ownScript = path.join(home, 'plugins', 'agent-advisor', 'src', 'mcp-server.mjs')

    // Seed clean Gemini JSON, OpenCode JSON, and Grok TOML with other existing settings
    const geminiPath = path.join(home, '.gemini', 'settings.json')
    await fs.mkdir(path.dirname(geminiPath), { recursive: true })
    await fs.writeFile(
      geminiPath,
      JSON.stringify({ theme: 'dark', mcpServers: { keepme: { command: 'echo' } } }, null, 2),
      'utf8'
    )

    const opencodePath = path.join(home, '.config', 'opencode', 'opencode.json')
    await fs.mkdir(path.dirname(opencodePath), { recursive: true })
    await fs.writeFile(
      opencodePath,
      JSON.stringify({ mcp: { keepme: { type: 'local', command: ['echo'] } } }, null, 2),
      'utf8'
    )

    const grokPath = path.join(home, '.grok', 'config.toml')
    await fs.mkdir(path.dirname(grokPath), { recursive: true })
    await fs.writeFile(
      grokPath,
      '[models]\ndefault = "grok-4.7"\n\n[mcp_servers.keepme]\ncommand = "echo"\n',
      'utf8'
    )

    const connectRes = await connectAllAgents({
      homeDir: home,
      mcpScriptPath: ownScript,
      skipCliLookup: true
    })
    assert.equal(connectRes.ok, true)
    assert.ok(connectRes.changed.includes('Gemini CLI'))
    assert.ok(connectRes.changed.includes('OpenCode'))
    assert.ok(connectRes.changed.includes('Grok'))

    const geminiAfterConnect = JSON.parse(await fs.readFile(geminiPath, 'utf8')) as {
      theme: string
      mcpServers: Record<string, unknown>
    }
    assert.equal(geminiAfterConnect.theme, 'dark')
    assert.ok('keepme' in geminiAfterConnect.mcpServers)
    assert.ok('advisor' in geminiAfterConnect.mcpServers)

    const skillFile = path.join(home, '.agents', 'skills', SKILL_DIR_NAME, 'SKILL.md')
    const skillText = await fs.readFile(skillFile, 'utf8')
    assert.ok(skillText.includes(SKILL_MARKER))

    // Disconnect removes only our entries and leaves all user settings intact
    const disconnectRes = await disconnectAllAgents({
      homeDir: home,
      mcpScriptPath: ownScript,
      skipCliLookup: true
    })
    assert.equal(disconnectRes.ok, true)
    assert.ok(disconnectRes.changed.includes('Gemini CLI'))
    assert.ok(disconnectRes.changed.includes('OpenCode'))
    assert.ok(disconnectRes.changed.includes('Grok'))

    const geminiAfterDisconnect = JSON.parse(await fs.readFile(geminiPath, 'utf8')) as {
      theme: string
      mcpServers: Record<string, unknown>
    }
    assert.equal(geminiAfterDisconnect.theme, 'dark')
    assert.ok('keepme' in geminiAfterDisconnect.mcpServers)
    assert.ok(!('advisor' in geminiAfterDisconnect.mcpServers))

    const opencodeAfterDisconnect = JSON.parse(await fs.readFile(opencodePath, 'utf8')) as {
      mcp: Record<string, unknown>
    }
    assert.ok('keepme' in opencodeAfterDisconnect.mcp)
    assert.ok(!('advisor' in opencodeAfterDisconnect.mcp))

    const grokAfterDisconnect = await fs.readFile(grokPath, 'utf8')
    assert.ok(grokAfterDisconnect.includes('[mcp_servers.keepme]'))
    assert.ok(!grokAfterDisconnect.includes('[mcp_servers.advisor]'))

    await assert.rejects(() => fs.access(skillFile))
  })
})
