# Contributing to browser-gateway

Thank you for helping. Bug reports, fixes, docs and new provider support are all welcome.

## Reporting a bug

Open an issue at https://github.com/browser-gateway/browser-gateway/issues with:

- the browser-gateway version (`browser-gateway --version`) and how you run it (npm, Docker, library)
- the provider you route to, if it matters
- what you did, what you expected, and what happened instead
- logs or a small `gateway.yml` that shows the problem, with tokens and passwords removed

**Security problems are not bugs to file in public.** Report them privately as described in [SECURITY.md](SECURITY.md).

## Proposing a change

For anything bigger than a small fix, open an issue first so we can agree on the approach before you write the code.

1. Fork the repo and create a branch from `main`.
2. Make the change, with tests for any behaviour you add or fix.
3. Run the checks below and make sure they pass.
4. Open a pull request that says what changed and why, and links the issue if there is one.

## Running it locally

Node.js 22.12 or later.

```bash
npm ci
npm run build
npm run test:run
```

Every pull request must pass the same gates CI runs:

```bash
npm run lint          # type check
npm run lint:eslint   # lint, no warnings allowed
npm run lint:dup      # duplicate code
npm run lint:dead     # unused code and dependencies
npm run api:check     # public API surface
npm run catalog:check # helper catalog is current
```

The dashboard lives in `web/` and has its own `npm ci`, `npm run lint` and `npm run build`.

## Guidelines

- Keep pull requests focused on one change.
- Match the existing style. Names and structure should explain the code; add comments only where the logic is not obvious.
- Do not add a dependency without a good reason; say why in the pull request.
- Never commit secrets, real provider tokens or personal data, including in tests and examples.
- Changes to the public API, the config format or the CDP behaviour need a note in the pull request on how existing users are affected.

## Review

The maintainer reviews every pull request. CI must be green before anything is merged. You may be asked for changes; that is normal and not a rejection. How decisions are made is described in [GOVERNANCE.md](GOVERNANCE.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
