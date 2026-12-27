# omp-changed

Shows what an agent's edits actually changed in your running app. It runs the old and new versions side by side, compares screenshots of your pages and the JSON your API returns, and marks each one **CHANGED** or **SAME**. It then colours your diff to show which lines caused which change. If something looks wrong, one click sends it back to [omp](https://github.com/can1357/oh-my-pi) to fix.

## Install

```sh
omp plugin link /path/to/omp-changed
```

You need Git, Bash and Chrome. Set `CHROME_PATH` if Chrome is somewhere unusual. Cloning a Postgres database also needs `psql` and `pg_dump` on your `PATH`.

## Set up a project

Add `.changed.json` to the root of the repo:

```json
{
	"build": "go build -o bin/app ./cmd/app",
	"start": "./bin/app serve",
	"ready": "/healthz",
	"env": { "ADDR": "127.0.0.1:${PORT}" },
	"database": { "url": "postgres://localhost:5432/app_dev", "env": "DATABASE_URL" },
	"pages": ["/", "/orders"],
	"requests": ["/api/orders?status=paid"]
}
```

| Key | Meaning |
|---|---|
| `start` | Required. Starts the app, which must listen on `$PORT`. |
| `pages` | Pages to screenshot. GET requests they make to the same origin are compared automatically. |
| `requests` | More GET endpoints to compare. `pages` or `requests` must have an entry. |
| `build` | Runs once in each copy before `start`. |
| `ready` | Path polled until the app is up. Default `/`. |
| `env` | Extra environment variables. `${PORT}` is replaced. |
| `database` | Local Postgres database to clone for each copy. The clone's URL is passed in the variable named by `env`. |
| `link` | Gitignored paths to symlink into each copy, such as `node_modules`. |
| `copy` | Gitignored paths to copy into each copy, such as a SQLite file. |
| `headers` | Headers sent with `requests`, such as an auth token. |
| `ignore` | Response fields whose value may differ, such as `runs[*].duration_ms`. Going missing is still reported. |
| `hide` | CSS selectors to blank out in screenshots, such as `.last-updated`. |
| `viewport` | Default `{ "width": 1440, "height": 900 }`. |
| `auto` | Compare after every agent run that changed files. Default `false`. |
| `startTimeoutSeconds` | Default `120`. |

## Use

| Command | Effect |
|---|---|
| `/changed` | Compare, and open the results page |
| `/changed accept` | Accept the changes; same as **Accept all** |
| `/changed reset` | Make the current code the new "before" |
| `/changed stop` | Stop the running copies |

"Before" is your code as it was at your first prompt, including uncommitted work, or the last commit if you haven't sent a prompt. It stays the same until you accept, so a follow-up fix is still compared with the original.

The agent also gets a `compare_behavior` tool, so it can check its own work.

## How it works

1. The working tree is recorded as a Git commit that no branch points to. Your files, index and branches are not touched.
2. Four copies start, each with its own folder, port and database: the old code three times and the new code once.
3. Whatever differs between the old copies is noise, such as timestamps, and is ignored.
4. Copies are removed when you compare again, accept, stop, or quit omp. Anything left by a crash is removed on the next run.

### Finding the code behind a change

After a comparison, the plugin undoes parts of your edit, runs the app again, and sees which changes go away. It works in any language because it only looks at the running app.

- It undoes half of the edits at a time, so edits with no visible effect are ruled out together. The run stops after about 40 versions of the app.
- Edits that only work together, such as a function renamed in two files, are reported as one group.
- Changes that come out differently each time the new code runs are marked as such and not blamed on any line.
- The results are usable straight away. Numbers appear on the changes as their causes are found, and **Looks wrong** includes the lines found so far.

## Limits

- **Commands in `.changed.json` run on your machine.** Read the file before using this in a repo you don't trust.
- Only GET requests are compared.
- Copies share everything except files, port and database. An app that sends email or calls a paid API on startup does so in every copy, including the ones started to find causes.
- A frontend with a hardcoded API address, such as `localhost:8080`, talks to your dev server and not to its own copy.
- Pages are captured logged out, as they first load, up to 8000 pixels tall.
- A value that varies between runs can still look like a change if all three old copies happen to agree. Latency figures often do this. List them in `ignore` for responses and `hide` for pages.
- A real change within about 24 pixels of a noisy area is not highlighted. It still counts as changed if its text changed, unless the line differs only in its numbers from a line known to be noisy.

## Develop

```sh
bun install
bun run check
bun test
```

Without Bun installed, `BUN_BE_BUN=1 omp` behaves as `bun`.
