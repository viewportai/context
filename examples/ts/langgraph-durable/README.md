# langgraph-durable

A hand-built LangGraph `StateGraph` with Viewport Context, shaped for a durable runtime: the model call runs inside
a durable step, and Context's work (assembling the request, applying `load_skill`) is pure, so replaying the graph
rebuilds the same state without calling the model again. `durableStep` is a stand-in for your runtime's step API;
the Python twin runs the model step under real DBOS (SQLite, no server). No API key.

```sh
make build   # once, from the repo root
node --experimental-strip-types main.ts
```
