# query-gate

Lets a coding agent write SQL for a production database without ever being able to run it. The
agent queues queries; a person reads each one on a local page, approves the batch with Touch ID,
confirms each query, and the result goes back to the agent's session.

## Requirements

- macOS: approvals use Touch ID through WebAuthn, and the key that seals them lives in the
  Keychain.
- Node 24 or later, and Chrome or Safari for the page.
- MySQL 8, or a MySQL-based service such as Aurora MySQL (not MariaDB), reached directly or
  through a tunnel command.

## How the gate holds

- Only the page server connects to a database. The agent's side (`query-gate mcp`, and
  `query-gate propose`) reads and writes a local SQLite store and never loads a database driver
  or the page server's code.
- The password is typed into the page when connecting and kept only in the page server's memory
  until Stop. It never goes in the config, on disk or in a log.
- Approving a batch needs a Touch ID check (WebAuthn, user verification required), bound to the
  exact SQL of every query shown at that moment. A query added or changed afterwards needs a new
  approval. Each query still needs its own Confirm click, in order.
- The Touch ID public key is sealed with a random key kept in the macOS Keychain, in an item that
  trusts no application, so a key file written by anything that can't read it is ignored. macOS
  asks to allow that read at each Connect: choose Allow, never Always Allow, which would let
  anything running as you read the key without asking. If Connect ever goes through without that prompt,
  the item was replaced: the seal can't tell an item someone else added from the one query-gate
  made, so treat it as tampering.
- Every request that changes anything must come from `http://localhost:<port>` with the session
  cookie set at connect. A wrong password leaves the current session and connection as they were.
- The local leg to the tunnel is trusted as it is. A connection can add `tls` (a CA bundle and
  the host name on the server's certificate) when its server requires TLS or that leg shouldn't
  be trusted; the certificate is then checked before the password is sent.
- Registering a Touch ID key asks for the database password again.
- The page server refuses to start with a debugger attached or attachable: it runs with
  `--disable-sigusr1`, and on macOS it refuses while Developer Mode is on and node is signed with
  `get-task-allow` (the official build is), since lldb could then attach without asking.
- It reads every file the page loads once, at startup, and keeps its own files
  (`~/.query-gate`) private to the owner.
- Only single read-only statements pass (`SELECT`, `WITH`, `EXPLAIN`, `SHOW`, `DESCRIBE`,
  `TABLE`), checked when queued and again right before running. The session itself is
  `READ ONLY` with a `max_execution_time` cap, and Cancel kills the query.

## Use

```sh
npm install
npm run install:packed        # installs a packed copy, so editing this checkout can't change it
mkdir -p ~/.query-gate && cp config.example.json ~/.query-gate/config.json   # then edit it
query-gate ui                 # open http://localhost:4480/
query-gate propose --file plan.sql --batch-title "Plan check"
```

The config lives at `~/.query-gate/config.json`, or wherever `QUERY_GATE_CONFIG` points. The
agent's side and the guard read only that one, so `--config` is for running commands by hand.

For TLS, add `"tls": { "ca": "<CA bundle>", "servername": "<host on the
certificate>" }` to the connection (for Amazon RDS, the region's bundle from AWS and the
endpoint name).

`largeTables` names a connection's tables big enough that a query on them without a `WHERE`
gets a warning (so does `SELECT *`); warnings never stop a query. Result rows are kept for
`retention.rowsDays` days (30 by default), after which only the summary stays, and plans are kept.
The page's History section searches earlier queries by words, connection and date, compares two
results side by side, and queues a query again (it still needs approving).

A query file may start with `-- title:`, `-- purpose:` and `-- means:` lines. If a connection's
port already answers (a tunnel you started), it is used as it is. If it doesn't and the connection
has a `tunnel.command`, the page starts the tunnel, and it only ever stops a tunnel it started.

## With a coding agent

`query-gate mcp` serves the agent's tools over MCP: `propose` (queue a batch), `wait_result`
(returns as soon as the person runs, skips or comments on a query), `update`, `withdraw`,
`get_result`, `list`, `search_history`, and `render` (counts, timings and plans as text for
notes and pull requests, never rows). `propose` and `wait_result` also say when the page isn't running, so the agent
asks for it to be started instead of waiting for nobody.

The repo is also a Claude Code plugin marketplace. The `query-gate` plugin registers the MCP
server, a skill for the propose, wait and adapt loop, a check at session start, and a guard on
every tool call. The guard refuses, as a backup to the gate: the ports of the configured databases and the page, starting `cloudflared`, query-gate's Keychain item and any Keychain
writes, debuggers and SIGUSR1, `launchctl setenv`, and changes to query-gate's data, config,
install, guard and the shell's startup files.

```sh
# from the installed copy, not a checkout: the guard must not run from files that are edited
claude plugin marketplace add "$(npm root -g)/query-gate"
claude plugin install query-gate@query-gate
query-gate doctor             # checks node, the config, the data folder, debugger risk, ports
```

## Develop

```sh
npm run check                                   # lint, format, typecheck, tests
# also runs the runner tests on a real MySQL, a throwaway one only: they create and drop a
# qg_test database and briefly change the global sql_mode (the TLS ones use its CA and name):
QG_TEST_MYSQL=user:password@127.0.0.1:3306 QG_TEST_MYSQL_CA=ca.pem QG_TEST_MYSQL_NAME=<cert host> npm test
npm run dev -- ui --dev                         # serves the page straight from the sources
```

## License

MIT
