# PEACI Round 4 Hub

Participant hub for the WWF PEACI Mentorship, 4th Round (WWF Madagascar, WWF Malaysia and WWF Zambia), built by MarketEdge.

The site is a single page, `index.html`, with its images and one PDF in `assets/`. To publish it, turn on GitHub Pages for the `main` branch, root folder.

Examples marked "fictional" on the site are invented for learning.

## AI agents

Each agent card links to `agent.html?agent=<name>`, a chat page that calls the proxy in `server/`. The proxy holds the OpenAI API key and maps each agent name to its saved OpenAI agent ID (`server/src/agents.js`). The browser never sees the key or the IDs.

- Endpoint: `POST /api/peaci/ask` with `{ "agent": "peaci-coach", "message": "...", "sessionId": "optional" }`. It returns `{ agent, sessionId, environment, reply }`.
- File uploads: send the same fields as `multipart/form-data` with one `file` part. Allowed types are PDF, DOCX, XLSX, TXT, CSV, PNG, JPG, GIF and WEBP. The proxy checks each file's contents as well as its extension, and rejects Office files with macros. Files are held in memory only, never written to Render's disk, then uploaded to the OpenAI Files API with an expiry. A conversation that starts with a file runs in an OpenAI-hosted sandbox with network access disabled, and the file is placed at `/workspace/input/<name>`. Images are also sent inline so the agent can see them. Later files in the same conversation are added to that sandbox. If the sandbox has paused after a few idle minutes, the proxy runs a short hidden turn to wake it, then adds the file. A conversation that started without a file stays text-only, so the chat page offers to start a new conversation.
- The proxy starts an OpenAI Agents API session (`agent_id`, environment `none`) for a new conversation, or continues `sessionId` if that session was created for the same agent.
- Voice input: the chat page has a microphone button for every agent. It records up to 2 minutes in the browser (MediaRecorder), sends the audio to `POST /api/peaci/transcribe` as `multipart/form-data` (`audio`, `agent`, `lang`), and inserts the returned `{ text }` into the message box at the cursor so the user can edit it before sending. The proxy accepts WebM, OGG, MP4 (Safari and iPhone), MP3 and WAV, checks the file contents as well as the declared type, keeps audio in memory only, and sends it to OpenAI's transcription API with the chat language as a hint. It never logs audio or transcripts. The button is hidden in browsers without MediaRecorder, and the microphone is released after each recording.
- Safeguards: an agent allowlist, input validation (8,000-character messages), file type and size checks, CORS limited to `ALLOWED_ORIGINS`, per-IP rate limits, and a spend cap per conversation.

### Deploy on Render

1. In Render, choose **New > Blueprint** and select this repository. `render.yaml` creates the `peaci-agents` web service from `server/`.
2. When prompted, set `OPENAI_API_KEY`. Use a key from the OpenAI project that owns the agents.
3. If the service URL is not `https://wwf-jn8y.onrender.com`, update `API_BASE` at the top of the script in `agent.html`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | (required) | OpenAI key, set only in Render |
| `ALLOWED_ORIGINS` | `https://marketedgeglobal.github.io,https://www.marketedgeglobal.com,https://marketedgeglobal.com` | Comma-separated sites allowed to call the proxy |
| `RATE_LIMIT_PER_MINUTE` | `10` | Messages per IP per minute |
| `RATE_LIMIT_PER_DAY` | `150` | Messages per IP per day |
| `SESSION_SPEND_LIMIT_CENTS` | `200` | Best-effort OpenAI spend cap per conversation, in US cents |
| `TURN_TIMEOUT_MS` | `120000` | Longest wait for one agent reply |
| `FILE_TURN_TIMEOUT_MS` | `300000` | Longest wait for a reply when a file is attached (the sandbox needs to start) |
| `MAX_UPLOAD_MB` | `20` | Largest document upload (capped at 50) |
| `MAX_IMAGE_MB` | `10` | Largest image upload (capped at 20) |
| `UPLOADS_PER_DAY` | `30` | File uploads per IP per day |
| `FILE_RETENTION_SECONDS` | `86400` | When OpenAI deletes the uploaded copy (1 hour to 30 days) |
| `TRANSCRIBE_MODEL` | `gpt-4o-mini-transcribe` | OpenAI model used for voice input |
| `MAX_AUDIO_MB` | `10` | Largest voice recording (capped at 25, OpenAI's limit) |
| `TRANSCRIBE_PER_MINUTE` | `6` | Voice recordings per IP per minute |
| `TRANSCRIBE_PER_DAY` | `100` | Voice recordings per IP per day |

To add an agent, add its name and ID to `server/src/agents.js`, its card to `AGENTS` in `index.html`, and its title to `AGENT_INFO` in `agent.html`.

Run the proxy tests with `cd server && npm test`.

## Persona portraits

The images in `assets/avatars/` are AI-generated illustrations made in Canva from written descriptions. They show fictional composite characters and are not photos of real people. The sea-based community persona uses a scene in place of a face.

## Chat language

The chat page (`agent.html`) offers English, French and Bahasa Malaysia. The switch changes the page text and sends `lang` (`en`, `fr` or `ms`) with each message. The server adds a short language instruction to that turn, so the saved agents and their prompts stay in English. A link can set the language with `&lang=fr`. The hub itself (`index.html`) stays in English.
