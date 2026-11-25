# langgraph-durable

A hand-built LangGraph `StateGraph` with Viewport Context, run as a real [DBOS](https://docs.dbos.dev) workflow. The
model call is a `@DBOS.step()`, and Context's own work (assembling the request, applying `load_skill`) is pure, so
replaying the graph rebuilds the same state without calling the model again.

What it does, with no API key, no network and no Postgres:

- configures DBOS with a SQLite system database in a temp directory (deleted at the end) and launches it;
- runs the graph inside a `@DBOS.workflow()` under the workflow id `customer-42`; the model node calls the DBOS step;
- starts the same workflow id again: DBOS returns the recorded outcome and does not run the steps, so the model is not
  called a second time and the messages and the `skills` state are identical;
- shuts DBOS down (`DBOS.destroy()`).

Side-effecting tools belong in DBOS steps of their own; `load_skill` needs none because it only changes session state.
`dbos` is a dev dependency of the Python package (not an extra: Context has no DBOS adapter).

```sh
uv run --project ../../../python --all-extras python main.py   # from this directory
```
