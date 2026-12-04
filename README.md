# PEACI Round 4 Hub

Participant hub for the WWF PEACI Mentorship, 4th Round (WWF Madagascar, WWF Malaysia and WWF Zambia), built by MarketEdge.

The site is a single page, `index.html`, with its images and one PDF in `assets/`. To publish it, turn on GitHub Pages for the `main` branch, root folder.

Examples marked "fictional" on the site are invented for learning.

## AI agents

Each agent card links to `agent.html?agent=<name>`, a chat page that calls the proxy in `server/`. The proxy holds the OpenAI API key and maps each agent name to its saved OpenAI agent ID (`server/src/agents.js`). The browser never sees the key or the IDs.

- Endpoint: `POST /api/peaci/ask` with `{ "agent": "peaci-coach", "message": "...", "sessionId": "optional" }`. It returns `{ agent, sessionId, reply }`.
- The proxy starts an OpenAI Agents API session (`agent_id`, environment `none`) for a new conversation, or continues `sessionId` if that session was created for the same agent.
- Safeguards: an agent allowlist, input validation (8,000-character messages), CORS limited to `ALLOWED_ORIGINS`, per-IP rate limits, and a spend cap per conversation.

### Deploy on Render

1. In Render, choose **New > Blueprint** and select this repository. `render.yaml` creates the `peaci-agents` web service from `server/`.
2. When prompted, set `OPENAI_API_KEY`. Use a key from the OpenAI project that owns the agents.
3. If the service URL is not `https://peaci-agents.onrender.com`, update `API_BASE` at the top of the script in `agent.html`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | (required) | OpenAI key, set only in Render |
| `ALLOWED_ORIGINS` | `https://marketedgeglobal.github.io` | Comma-separated sites allowed to call the proxy |
| `RATE_LIMIT_PER_MINUTE` | `10` | Messages per IP per minute |
| `RATE_LIMIT_PER_DAY` | `150` | Messages per IP per day |
| `SESSION_SPEND_LIMIT_CENTS` | `200` | Best-effort OpenAI spend cap per conversation, in US cents |
| `TURN_TIMEOUT_MS` | `120000` | Longest wait for one agent reply |

To add an agent, add its name and ID to `server/src/agents.js`, its card to `AGENTS` in `index.html`, and its title to `AGENT_INFO` in `agent.html`.

Run the proxy tests with `cd server && npm test`.
