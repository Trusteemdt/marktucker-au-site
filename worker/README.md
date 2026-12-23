# The members' API (not deployed)

Runs on Cloudflare Workers at `api.marktucker.au`. It signs members in by an emailed
link, checks that their Stripe membership is active, counts their questions each
month, and passes each question to Claude with the guide's instructions and Mark's
maxims as the cached system prompt.

**The maxims are not in this repository.** This repository is public. The guide
bundle (instructions plus skills) is uploaded straight into the Worker's KV store as
the key `bundle` and is never sent to a browser.

To switch it on, once Mark says yes:
1. Cloudflare account, `wrangler kv namespace create KV`, put its id in `wrangler.toml`.
2. `wrangler kv key put --binding KV bundle --path bundle.json` (the bundle file is kept privately, outside this repository).
3. `wrangler secret put` for ANTHROPIC_API_KEY, SESSION_SECRET, STRIPE_SECRET_KEY, RESEND_API_KEY.
4. `wrangler deploy`.
5. Put `https://api.marktucker.au` into the `mt-api` meta tag of `login.html` and `guide.html`.
