---
name: query-gate
description: Ask a person to run SQL against a production database through query-gate, read the results as they come, and adapt. Use whenever a question needs real data (row counts, a query plan, timings, whether some rows exist), when a review or design asks for a measurement, or to look up queries run earlier. You never run these queries yourself.
---

# Asking for queries with query-gate

You can't run SQL against the databases query-gate guards, and you shouldn't try another way.
You queue it, the person reads it on the query-gate page, approves the batch with Touch ID and
confirms each query in order, and the results come back to you.

## Before asking

- `search_history` first, with the table, the question or a theme: it may already be answered.
- Write one read-only statement per query: `SELECT`, `WITH`, `EXPLAIN` (`FORMAT=TREE` for plans),
  `SHOW` (with `LIKE`, not `WHERE`) or `DESCRIBE`. Anything else is refused when queued.
- Inline literal values. Never `SET @var` or `@var`: they're refused, and they change the plan.
- Prefer counts and aggregates. Ask for rows only when the rows are the answer.
- Bound big tables by a date range or an indexed filter.
- For a plan or timing question, use the SQL the code really generates (a query log, the query
  builder's own output in a test), with parameters inlined, and say `source: "captured"`. A
  hand-written statement is `source: "draft"`: it can plan differently.

## The loop

1. `propose` the queries as one batch, in the order they should run. Give each a short `title`,
   the `purpose`, and in `means` what each possible result would mean. Put who asks in `origin`
   (`{ tool, ticket, finding, ledger }`) and themes in `tags`, so the history can be searched.
2. Tell the person in one line that the batch is waiting, with the page link `propose` returned.
   If `propose` says `pageRunning: false`, the page isn't up and nobody can approve anything: ask
   the person to start it (`query-gate ui`) and wait for their word before step 3.
3. `wait_result` with the batch id. It returns when a query finishes, is skipped, gets a comment
   or a note, or the person cancels it. Read every result and comment. The person may also answer
   a query that has `means` without running it: its `outcome` is `assume-real`, `assume-not` or
   `later`. Treat an assumption as the person's call, not as a measurement.
4. Adapt before the next query runs: `update` a waiting query, `propose` more into the same batch
   (`batch_id`), `withdraw` what is no longer needed, or stop when you have the answer. A change
   to the batch needs the person's approval again, so change only what the last result calls for.
5. Repeat from 3 until nothing is open, or you have what you need.

`wait_result` gives up after its timeout (10 minutes by default) and says what is still waiting.
Call it again; don't fall back to anything else. If it returns `page not running`, the page was
stopped: ask the person to start it again (`query-gate ui`) before the next wait.

## Using results

- `get_result` pages through rows (cells are capped) or gives the plan as text.
- Anything that leaves the session (decision logs, design notes, facts files, pull requests)
  comes from `render`: `summary` (counts, timing, a short plan) or `fact` (one table row). Never
  paste rows from production into those.
- The person's comment on a query and their note on a result are part of the answer: read them.
