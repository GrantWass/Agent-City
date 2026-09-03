# Reddit integration setup

The Reddit integration lets an agent read subreddits: post feeds, search, and
comment threads. It is read-only and uses the official API.

## Credentials (recommended)

Reddit blocks unauthenticated JSON requests from many networks (you'll see
"blocked due to a network policy"), so a free "script app" is effectively
required:

1. While logged in to Reddit, go to <https://www.reddit.com/prefs/apps> and
   click **create another app…**.
2. Choose the **script** type, give it a name, and set the redirect url to
   `http://localhost` (nothing listens there; it's just required).
3. Note the **client id** (the string under the app name) and the **secret**.
4. Add all four values to `orchestrator/.env` — they must belong to the same
   account you want to browse as:

   ```sh
   REDDIT_CLIENT_ID=your-client-id
   REDDIT_CLIENT_SECRET=your-secret
   REDDIT_USERNAME=your-reddit-username
   REDDIT_PASSWORD=your-reddit-password
   ```

5. Restart the API so the variables are picked up.

This authenticates as your own account via OAuth with read-only calls only —
the agent never posts, votes, or moderates. Rate limits are generous (~100
requests/minute).

## Attaching it to an agent

In the UI, open an agent's config panel and pick **Reddit** from the tool-server
list ("Read subreddits, search posts, read comment threads"). The seeded
**Market Research** agent has it attached already on fresh installs.

## Tools

| Tool | What it does |
|---|---|
| `reddit_posts` | Read a subreddit's `new`/`hot`/`top` feed |
| `reddit_search` | Search one subreddit or all of Reddit |
| `reddit_comments` | Read a post's top-level comment thread |

## Troubleshooting

- **"Reddit auth failed"** — re-check the four env values; the password is your
  Reddit login password, and the id/secret must come from the same *script*
  app.
- **403 without credentials configured** — expected on blocked networks;
  follow step 1–4 above.
- **429 responses** — rate limited; wait a minute between calls.
