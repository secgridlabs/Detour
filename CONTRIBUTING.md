# Contributing to Detour

Thanks for taking an interest. Issues, ideas and pull requests are all welcome.

## Getting set up

Detour has **no runtime dependencies and no build step**. The `src/` folder is the extension; it is what ships.

Requirements:

- Firefox (115 or newer)
- Node.js 18+ — unit tests, lint and packaging
- Python 3.9+ — end-to-end tests only

```sh
git clone https://github.com/SecGridLabs/Detour.git
cd Detour
npm test            # 43 unit tests, no install needed
```

There is no `npm install` step, because there are no dependencies.

## Running it

Load it into a throwaway Firefox profile with auto-reload:

```sh
npx --yes web-ext@8.3.0 run --source-dir src
```

Or load it by hand: open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `src/manifest.json`.

## Before you open a pull request

```sh
npm test          # unit tests must pass
npm run lint      # Mozilla's add-on validator, the same checks AMO runs
```

`npm run lint` reports two known warnings about `commands.openShortcutSettings`. That is expected — the linter's API list predates the function. Anything else should be fixed.

For a change that touches routing, settings or the proxy wiring, also run the end-to-end suite:

```sh
python3 -m venv .venv
.venv/bin/pip install -r tests/e2e/requirements.txt
# download geckodriver v0.35.0 from
# https://github.com/mozilla/geckodriver/releases/tag/v0.35.0
.venv/bin/python tests/e2e/run_e2e.py --geckodriver /path/to/geckodriver
```

The test servers are entirely local and use made-up `.test` host names, so no internet access is needed.

## How the code is laid out

- **`src/lib/core.js`** holds all the decision logic as pure functions: endpoint parsing, host patterns, the routing decision, settings validation, import/export. It makes **no browser API calls**, which is why it runs unchanged in Node for the unit tests.
- **`src/background.js`** wires that logic to Firefox: `proxy.onRequest`, webRequest listeners, the toolbar button, context menus, the keyboard command and the message API.
- **`popup.*` and `options.*`** never write storage directly. They send messages, so the background stays the single writer.

Keep new logic in `core.js` where you can — it is the part that is cheap to test.

## What we look for

- **New behaviour comes with a test.** Routing changes in particular: `tests/unit/core.test.js` covers every rule and their order, and a change that is not covered there is hard to review.
- **Don't add dependencies.** Both the extension and the test suite are dependency-free, and keeping it that way is deliberate: it means an AMO reviewer can read every line that ships.
- **No minified or generated code**, for the same reason.
- Match the surrounding style. There is no linter config to satisfy beyond web-ext.
- Keep pull requests focused on one thing.

## Reporting bugs

Open an issue at <https://github.com/SecGridLabs/Detour/issues> with your Firefox version, your OS, what you expected and what happened. For a routing bug, the profile type and the relevant include/bypass lines are usually what settles it.

**Found a security issue? Please don't open a public issue** — see [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
