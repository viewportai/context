# testing

Testing context behaviour with a scripted model, fake skills and tools, and a deterministic word counter: which
skills loaded, which calls were refused, budgets and cache invalidations. No model and no API key.

```sh
make build   # once, from the repo root
node --experimental-strip-types main.ts
```
