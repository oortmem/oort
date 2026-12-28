# oortmem

The `oort` command line. It gives your coding agent a memory that stays correct as facts change.

```sh
npm install -g oortmem
oort setup
```

`oort setup` finds your agents (Claude Code, Claude Desktop, Codex, Cursor, VS Code, Gemini CLI), connects them and checks that recall works.

Other commands you will use:

- `oort doctor` checks keys, hooks, connectors and the store.
- `oort update` updates every copy of oort on the machine (the one the hooks run included) to the latest release. Once a day oort checks npm for one and says so; `OORT_NO_UPDATE_CHECK=1` turns that off.
- `oort mcp` runs the local MCP server for any MCP client.
- `oort connect <host>` and `oort disconnect <host>` add or remove one agent (`oort install <host>` does the same).
- `oort serve` is a local daemon that makes the Claude Code hooks faster. The hooks start it themselves when it is not running and it exits when idle; `{ "serve": { "autostart": false } }` in `~/.oort/config.json` turns that off, and the hooks work without it.
- `oort login` uses Oort Pro, so you need no vendor keys.
- `oort keys set <provider>` stores your own Voyage, TypeSafe, Nace.AI or Anthropic key. TypeSafe's Jev decides what to save, or Nace.AI's Drex when you choose it (`oort setup` asks when no key can decide yet).

## From code

The same package is a TypeScript library: the engine in your process, or Oort Cloud over HTTPS.

```ts
import { createOort, formatForPrompt } from 'oortmem';

const oort = await createOort();
const memory = formatForPrompt(await oort.recall('how do we deploy?'));
await oort.observe({ user: 'We deploy on Fridays now.', assistant: 'Noted.' });
```

Options, judgments, scopes, errors and serverless use: [docs/sdk.md](https://github.com/oortmem/oort/blob/main/docs/sdk.md). The Vercel AI SDK adapter is `oortmem/ai-sdk` (experimental).

Your memories stay on your machine, in `~/.oort`. Needs Node.js 22.15 or later.

Part of [Oort](https://github.com/oortmem/oort), open-source memory for AI agents. See the [main README](https://github.com/oortmem/oort#readme) for how the pieces fit. Apache-2.0.
