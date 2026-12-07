<p align="center">
  <img src="./assets/banner-github.jpg" alt="Agent Advisor — Советник для агентов в Orca" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./README.ru.md"><strong>Русский</strong></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Orca_Plugin-v2-0B0C10?style=flat-square&labelColor=181A20" alt="Orca Plugin v2" />
  <img src="https://img.shields.io/badge/Протокол-MCP-E5A53A?style=flat-square&labelColor=181A20" alt="MCP" />
  <img src="https://img.shields.io/badge/Зависимости-0-22C55E?style=flat-square&labelColor=181A20" alt="Zero Dependencies" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/Лицензия-MIT-6B7280?style=flat-square&labelColor=181A20" alt="MIT License" /></a>
</p>

---

**Agent Advisor** переносит идею команды **`/advisor` из Claude Code** на любых агентов внутри [Orca](https://orca.stably.ai).

Идея простая: рутинные правки, поиск по коду и запуск тестов делает быстрая рабочая модель, а старшая модель-советник подключается только в нужный момент — на сложной архитектурной развилке, при зацикливании на ошибках или для финального ревью перед завершением задачи.

Всё происходит незаметно в фоне. Рабочий агент сам вызывает MCP-инструмент `advisor`, старшая модель анализирует контекст в скрытом read-only режиме, и её совет возвращается прямо в текущий чат. Никаких лишних вкладок в воркспейсе и ручной пересылки контекста.

---

## Содержание

- [Как это работает](#как-это-работает)
- [Возможности](#возможности)
- [Провайдеры и модели](#провайдеры-и-модели)
- [Уровни советчика](#уровни-советчика)
- [Установка](#установка)
- [Подключение и отключение агентов](#подключение-и-отключение-агентов)
- [Команды и настройки](#команды-и-настройки)
- [Безопасность](#безопасность)
- [Разработка](#разработка)

---

## Как это работает

```mermaid
flowchart LR
    E["Рабочий агент<br/>Grok, OpenCode, Codex, Claude, Gemini..."]
    M["MCP-сервер advisor<br/>stdio-мост"]
    W["Воркер плагина Orca<br/>IPC · Треды · Предохранители"]
    A["Модель-советник<br/>Headless · Read-Only"]

    E -- "advisor(question, files)" --> M
    M -- "127.0.0.1 /v1/consult" --> W
    W -- "git diff + файлы + тред ветки" --> A
    A -- "план / разбор / вердикт" --> W
    W --> M
    M -- "результат инструмента" --> E
```

Когда агент обращается за советом, воркер сам собирает `git status`, актуальный `git diff`, запрошенные файлы и историю предыдущих консультаций по текущей ветке. Найденные секреты маскируются до отправки. Советник работает строго в режиме только чтения, а переписка сохраняется в `orca.storage` отдельно для каждой ветки, чтобы уточняющие вопросы не теряли контекст.

---

## Возможности

- **Вдохновлено `/advisor` из Claude Code, работает со всей Orca** — Поддерживаются `Grok`, `OpenCode`, `Codex`, `Claude Code`, `Gemini`, `Kilocode`, `Cline` и `Antigravity`.
- **Невидимая работа в фоне** — `Codex`, `Claude`, `Grok`, `Gemini` и прямые API выполняются в скрытом headless-режиме, не засоряя воркспейс лишними чатами.
- **Лаконичная панель управления** — Открывается кликом по **Advisor** в нижней строке Orca или по `Ctrl+Shift+A`: тумблер вкл/выкл, провайдер, модель, глубина рассуждений и частота советов.
- **Только реальные модели** — Список моделей подтягивается из локальных кэшей агентов, их CLI или живых API без устаревших хардкодов.
- **Отдельный выбор глубины рассуждений** — Уровень `Effort` (`low`, `medium`, `high`, `xhigh`, `max`) выставляется прямо рядом с моделью и не сбрасывается при смене пресета частоты.
- **Явное и обратимое подключение агентов** — Плагин не меняет чужие конфиги при старте. Вы видите точный список файлов в панели, подключаете агентов одной кнопкой и так же чисто отключаете обратно.
- **Предохранители** — Лимит автономных вызовов за ход, детектор зацикливания на повторяющихся ошибках и проверка крупных правок после завершения работы агента.
- **Ноль внешних зависимостей** — Чистый TypeScript, встроенные модули Node.js и нативные компоненты Orca на русском и английском языках.

---

## Провайдеры и модели

| Провайдер | Режим запуска | Лишняя вкладка | Откуда берутся модели |
| :--- | :--- | :---: | :--- |
| **Codex** | Headless `codex exec --sandbox read-only` | Нет | `~/.codex/models_cache.json` и `config.toml` |
| **Claude** | Headless `claude -p --tools ""` | Нет | `~/.claude/settings.json` и живой `/v1/models` |
| **Grok** | Headless `grok --prompt-file --output-format json` | Нет | Живой `grok models` и `config.toml` |
| **Gemini** | Headless `gemini -p "" --approval-mode plan` | Нет | `~/.gemini/settings.json` |
| **OpenCode / OpenCode 2** | Нативный агент Orca | Fallback | Живой `opencode models` |
| **Kilocode** | Нативный агент Orca | Fallback | Живой `kilo models` |
| **Cline / Antigravity** | Нативный агент Orca | Fallback | Локальный конфиг или дефолт Orca |
| **OpenRouter API** | Прямой HTTPS с prompt caching | Нет | `openrouter.ai/api/v1/models` |
| **Anthropic API** | Прямой HTTPS с prompt caching | Нет | `api.anthropic.com/v1/models` |
| **OpenAI / Compatible API** | Прямой HTTPS со своим Base URL | Нет | `<baseUrl>/models` |

Для каждого провайдера плагин запоминает последнюю выбранную модель отдельно.

---

## Уровни советчика

Вместо ручной настройки десятка параметров достаточно выбрать один из трёх пресетов. Выбранная модель и уровень рассуждений при этом сохраняются.

| Уровень | Вызовов за ход | Порог зацикливания | Проверка diff | Для каких задач |
| :--- | :---: | :---: | :---: | :--- |
| **Редко** | `2` | После `4` повторов | Выкл | Максимально быстрая работа; совет только в тупиках и на ключевых развилках |
| **Средне** | `4` | После `3` повторов | Предлагать | Сбалансированный режим на каждый день |
| **Часто** | `8` | После `2` повторов | Авто-ревью | Сложный рефакторинг, миграции и критичные участки кода |

---

## Установка

### Из Git через Orca CLI

```bash
orca plugin install https://github.com/aElDi/orca-agent-advisor --json
```

Просмотрите запрошенные права и подтвердите установку выданным отпечатком.

### Локальная установка для разработки

```bash
git clone https://github.com/aElDi/orca-agent-advisor.git
cd orca-agent-advisor
orca plugin dev load . --json
```

Подтвердите загрузку с выданным отпечатком:

```bash
orca plugin dev load . --json --approve <fingerprint>
```

Панель открывается кликом по **Advisor** в нижней строке статуса Orca или сочетанием `Ctrl+Shift+A` / `Cmd+Shift+A`.

---

## Подключение и отключение агентов

Agent Advisor **не изменяет конфиги других агентов при запуске**. Чтобы подключить локальных агентов:

1. Откройте панель **Advisor** и раскройте секцию **Подключение агентов**.
2. Проверьте список файлов, которые будут затронуты — файлы с ошибками JSON, комментариями JSONC или уже существующей сторонней записью `advisor` автоматически пропускаются.
3. Нажмите **Подключить агенты** — плагин атомарно пропишет MCP-сервер `advisor` и установит скилл `/orca-agent-advisor`.

### Удаление и ручная очистка

Перед отключением или удалением плагина нажмите **Отключить агенты** в панели или выполните команду **`Advisor: Disconnect Agents`**. Это удалит только собственные MCP-записи плагина и его файлы `orca-agent-advisor/SKILL.md`, не затрагивая остальные настройки и пользовательские скиллы.

Если плагин уже удалён и нужно почистить конфиги вручную:

- **Claude Code:** `claude mcp remove --scope user advisor` или удалите `mcpServers.advisor` из `~/.claude.json`
- **Codex CLI:** `codex mcp remove advisor` или удалите секцию `[mcp_servers.advisor]` из `~/.codex/config.toml`
- **Grok:** `grok mcp remove --scope user advisor` или удалите `[mcp_servers.advisor]` из `~/.grok/config.toml`
- **OpenCode / Kilocode:** удалите `mcp.advisor` из `~/.config/opencode/opencode.json` или `~/.config/kilo/kilo.json`
- **Gemini / Antigravity / Cline:** удалите `mcpServers.advisor` из `~/.gemini/settings.json`, `~/.gemini/antigravity/mcp_config.json` или `~/.cline/data/settings/cline_mcp_settings.json`
- **Скиллы:** удалите `~/.agents/skills/orca-agent-advisor/SKILL.md` и зеркала `skills/orca-agent-advisor/SKILL.md` внутри `~/.codex`, `~/.grok`, `~/.gemini`, `~/.claude`
- **IPC-файл:** удалите `~/.orca-agent-advisor/ipc.json`

---

## Команды и настройки

| Команда | Сочетание | Что делает |
| :--- | :--- | :--- |
| `Advisor: Open Panel` | `Mod+Shift+A` | Открывает боковую панель советника |
| `Advisor: Consult on Current Workspace` | — | Быстрая проверка текущего состояния воркспейса |
| `Advisor: Review Current Git Diff` | — | Аудит текущего diff с вердиктом `LGTM` или `CHANGES_REQUESTED` |
| `Advisor: Start New Thread` | — | Сбрасывает историю переписки с советником для текущего воркспейса |
| `Advisor: Reset Turn Call Budget` | — | Сбрасывает счётчик автономных обращений за ход |
| `Advisor: Toggle Loop Detection` | — | Включает или отключает детектор зацикливания |
| `Advisor: Disconnect Agents` | — | Удаляет собственные MCP-записи и копии скилла плагина |

Тонкие настройки — свой OpenAI-совместимый Base URL, лимит размера diff, маскирование секретов, уведомления и дополнительные инструкции — находятся в **Настройках Orca → Agent Advisor** на русском и английском языках.

---

## Безопасность

- **Строгий read-only** — Советник запускается в песочнице или без инструментов и не может менять файлы или выполнять команды.
- **Никаких скрытых правок при запуске** — Конфиги других агентов и скиллы меняются только по явному действию пользователя, записываются атомарно через временный файл и `rename`, а невалидный JSON и чужие записи пропускаются без перезаписи.
- **Защита от рекурсии** — При headless-запуске Codex и Claude инструмент `advisor` автоматически отключается у самого советника.
- **Защита секретов и путей** — API-ключи, bearer-токены и приватные ключи маскируются до отправки; чувствительные файлы вроде `.env`, `.pem` и `.key` пропускаются, а чтение файлов ограничено корнем воркспейса.
- **Прозрачность списка моделей Claude** — При выборе провайдера Claude плагин читает `ANTHROPIC_BASE_URL` и `ANTHROPIC_API_KEY` из `~/.claude/settings.json` исключительно для запроса `<ANTHROPIC_BASE_URL>/v1/models` к вашему собственному `http`/`https`-эндпоинту.
- **Шифрованное хранение ключей** — Опциональные API-ключи хранятся в системном кейринге через API секретов Orca.
- **Только `127.0.0.1`** — IPC-сервер слушает исключительно локальный loopback с проверкой токена в постоянном времени.

---

## Разработка

```bash
orca plugin types . --json
npx tsc -p . --noEmit
node --check src/mcp-server.mjs
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

Живой сквозной тест против локальных CLI и каталогов моделей:

```powershell
$env:ADVISOR_LIVE_E2E='1'; orca plugin test . --json
```

---

## Благодарности и лицензия

Идея вдохновлена стратегией **`/advisor`** в Claude Code от Anthropic.  
MIT © 2026 [aElDi](https://github.com/aElDi)
