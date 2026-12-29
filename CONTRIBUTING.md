# Contributing to Uglo CLI

Thanks for your interest in improving Uglo! This repository contains the open-source `@uglo/cli` npm package, the local MCP server, and the client-side S3/WebDAV adapters.

## Development

Requirements:

- Node.js 18 or newer
- npm

```bash
npm ci
npm run build
npm test
```

Useful commands:

```bash
npm run build       # Compile TypeScript to dist/
npm test            # Build and run the node:test suite
node dist/cli.js tools
```

## Project boundaries

- This repository is the client: CLI, local MCP server, tool schemas, and client-side S3-compatible / WebDAV adapters.
- OAuth/Cookie cloud providers are handled by the hosted Uglo gateway. The client calls the gateway API and does not store vendor tokens or cookies locally.
- The client keeps zero runtime dependencies. Please explain the reason, size, and alternatives before adding one.
- Keep MCP protocol output on stdout. Logs belong on stderr; stdout is reserved for protocol frames.

## Making changes

1. Open an issue or start a discussion for larger changes.
2. Keep changes focused and update both `README.md` and `README_zh.md` when user-facing behavior changes.
3. Add regression tests for protocol, tool, adapter, or security changes.
4. Run `npm run build` and `npm test` before opening a pull request.
5. Never commit API keys, tokens, cookies, private keys, `.env` files, or personal data. Use placeholders such as `sk-xxx` in tests and examples.

## Pull requests

Please include:

- What changed and why
- How it was tested
- Any compatibility or security considerations

By contributing, you agree that your contributions are licensed under the MIT License in [LICENSE](LICENSE).

## Release process

Releases are published from version tags by the GitHub Actions workflow using npm trusted publishing. Maintainers update `package.json` and `CHANGELOG.md`, create a version tag, and push the tag.

## Security

Please report security issues privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

## Code of Conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
