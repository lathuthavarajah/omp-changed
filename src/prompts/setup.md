Set up `/changed` for this project. It runs the app before and after an edit and compares pages and API responses.

Read how the app is built, started and configured, then write `.changed.json` in the root of the repository. Example:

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

- `start` is required and MUST listen on the port in `$PORT`. If the app reads another variable or flag, set it through `env` or the command, writing `${PORT}` where the port goes.
- `build` runs once before `start`. Set it whenever `start` serves build output, or stale output is compared.
- `ready` is a path that answers once the app is up. It defaults to `/`.
- `database` is only for a local Postgres database. Each version gets its own clone, passed in the variable named by `env`. Leave it out for anything else.
- `pages` lists paths to screenshot and `requests` lists GET paths that return data. Pick up to five of each that show the main features without a login. Requests made by the pages are compared automatically.
- Check that every program the commands use is installed, for example with `command -v`.
- Several versions of the app start at once. NEVER include a command or setting that sends messages, charges money or writes to a shared service.
- NEVER copy secrets into the file. Ignored files such as `.env` are already available to each version.

Do not start the app or change any other file. When done, summarize the file in two sentences and ask the user to check it and run `/changed`.
