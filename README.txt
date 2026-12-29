OPENINTEL v1.1 - PUBLIC RESEARCH PLATFORM

FOLDERS
  backend/   Python server, tests, requirements.txt, .env.example
  frontend/  web pages, scripts and styles (served by the backend)
  Keep both folders and the Dockerfile together.

RUN LOCALLY
  cd backend
  python -m venv .venv
  Windows: .venv\Scripts\activate     macOS/Linux: source .venv/bin/activate
  pip install -r requirements.txt
  copy .env.example to .env and set ADMIN_PASSWORD
  uvicorn app:app --reload
  open http://127.0.0.1:8000

DEPLOY ON RAILWAY
  1. Push this folder to a GitHub repository (.env is ignored by git).
  2. In Railway: New Project, deploy from that repository. It uses the Dockerfile.
  3. Add a PostgreSQL database to the project.
  4. On the app service set variables: DATABASE_URL (reference the database's
     DATABASE_URL), ADMIN_PASSWORD, and any API keys.
  5. Generate a public domain. Sign in as "admin".
  Keep ONE replica: monitoring and limits run inside the app process.
  Without PostgreSQL, data is lost on redeploy unless a volume is mounted.

NEW IN 1.5
- No-key options: Ollama for AI and SearXNG (JSON format enabled) for web search.
  Install and run them yourself; see .env.example. Deep Research with a local model
  is untested. Photo identification needs a model that accepts images.

NEW IN 1.4
- Statement Finder: dated statements by a public figure on a topic, with sources and
  possible changes of position. Needs ANTHROPIC_API_KEY. Uses 4 AI units per search,
  and makes two AI requests. Quotes are checked against page text; verify context yourself.
- Settings: AI_HOURLY_LIMIT, STATEMENT_PAGES, TRUST_PROXY (see .env.example).
  Higher values cost more.

NEW IN 1.1
- Deep Research (replaces Dig deeper): 1-3 rounds, pages and PDFs, records, other
  languages, one cited report with a claim check. Needs ANTHROPIC_API_KEY.
  Each run counts 4-8 of a user's 20 hourly AI units. Jobs are lost on restart.
- OpenAlex and fact-check sources; US court opinions and SEC filings in Deep Research.
  SEC search uses the endpoint behind SEC's website, which may change without notice.
- Ask a saved case a question.

NEW IN 1.0
- Records and connections: Wikidata and the GLEIF company register, with a graph
  and a source link for every connection. No keys needed.

NEW IN 0.9
- Dig deeper: AI plans follow-up searches, reads pages and writes a cited report.
- Place finder (OpenStreetMap). Public service rules: at most 1 request per second,
  attribution, no bulk use: https://operations.osmfoundation.org/policies/nominatim/
  Set NOMINATIM_CONTACT.
- Photo identification of objects, not people.
- Bluesky search and Mastodon hashtags.
- Paid AI actions are capped per user per hour.

FEATURES
- Accounts: the administrator adds and deletes users. Cases are private to their owner.
- Six sources, analysis, AI brief (each user can spend your AI credit).
- Read page: extracts article text from public pages that allow it.
- Automatic checks every 6 hours, daily or weekly, with optional Telegram alerts.
- v0.6/v0.7 cases: copy openintel.db into backend/ before the first start (SQLite only).

TESTS
  pip install pytest
  python -m pytest

RESPONSIBLE USE
  A name match is not proof of identity. Do not use this to target private
  individuals. Check provider terms before public or commercial use.
