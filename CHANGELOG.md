# Changelog

All notable changes to **Agent Advisor for Orca** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-07

### Changed
- **No external config writes on activation:** `autoConnectAgents` now defaults to `false`, and activating the plugin never modifies other agents' configs or skills automatically.
- **Explicit preview, Connect, and Disconnect:** Added an **Agent integrations** section in the Advisor panel that lists exact file paths before writing, plus **Connect agents** and **Disconnect agents** actions (and an `Advisor: Disconnect Agents` command) that remove only this plugin's own MCP entries and managed `SKILL.md` copies.
- **Safe atomic config writes:** Unparseable JSON/JSONC configs are skipped and reported instead of overwritten; all config and skill writes use temp-file + `rename`.
- **Conflict protection & namespaced skill:** Skill files use the namespaced `orca-agent-advisor` directory with an ownership marker, and existing foreign `advisor` MCP entries or user skills are never overwritten or removed.
- **Directory install polish:**
  - Declared `agent:launch` capability and wired Orca Host API `agent.launch` support for native agent fallback.
  - Dynamically resolved the installed plugin key (`aeldi.agent-advisor` / `local.agent-advisor`) in `advisor.open` instead of hard-coding `local.agent-advisor`.
  - Restricted `ANTHROPIC_BASE_URL` model discovery in `~/.claude/settings.json` to `http:` / `https:` URLs and documented it in the README.
  - Updated OpenRouter `http-referer` header to `https://github.com/aElDi/orca-agent-advisor`.

## [0.1.0] - 2026-11-26

### Added
- **Invisible Two-Tier Advisor (`advisor` MCP tool):** Brings a Claude Code `/advisor`-style workflow to any agent in Orca (`Grok`, `OpenCode`, `Codex`, `Claude Code`, `Gemini`, `Kilocode`, `Cline`, `Antigravity`).
- **Zero-Tab Headless Providers:** Silent background read-only execution for `Codex`, `Claude`, `Grok`, `Gemini`, plus direct APIs (`OpenRouter`, `Anthropic`, `OpenAI / Compatible`) and native Orca agent fallback.
- **Zero-Config Auto-Setup:** Automatically registers the `advisor` MCP bridge across installed local agents and installs the global `/advisor` skill on startup.
- **Live Model & Effort Pickers:** Automatically pulls real user-available models (`~/.codex/models_cache.json`, `grok models`, `opencode models`, `kilo models`, `~/.claude/settings.json` + `/v1/models`, OpenRouter, Anthropic, OpenAI) with direct `Thinking / Effort` control (`low`, `medium`, `high`, `xhigh`, `max`).
- **Minimal Control Panel:** Single-screen Orca Components panel with On/Off switch, Provider, Model, Thinking/Effort, Advisor level presets (`Rare` / `Balanced` / `Frequent`), and EN/RU localization.
- **Guardrails & Persistent Threads:** Per-workspace branch threads stored in `orca.storage`, secret redaction, path traversal protection, `agent.tool.after` loop detector, and `agent.status.changed` post-finish diff checks.
- **Editorial Brand Identity:** Custom minimalist icon (`assets/icon.png`), transparent panel mark (`assets/mark.png`), and Swiss-editorial cover (`assets/cover.jpg`).
