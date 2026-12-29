# Governance

This document describes who runs browser-gateway and how decisions are made.

## Maintainers

browser-gateway is maintained by [Isaac Ajetunmobi](https://github.com/iNerdStack), the project's creator and lead maintainer.

The lead maintainer:

- reviews and merges pull requests
- decides the roadmap and what goes into each release
- publishes releases to npm, the container registry and the MCP registry
- handles security reports under [SECURITY.md](SECURITY.md)
- keeps the CI gates, dependency updates and code scanning in place

## How decisions are made

Most decisions happen in the open, in issues and pull requests. Anyone can propose a change, and the reasons for a decision are written down where it was made.

For changes that affect users, such as the public API, the config format, defaults or security behaviour, the proposal is discussed in an issue before code is merged. The lead maintainer makes the final call and explains it.

## Security

Security reports go through the private channel in [SECURITY.md](SECURITY.md), never public issues. The lead maintainer triages each report, decides severity, ships the fix and publishes an advisory where needed. Fixes for accepted high-severity issues go out in the next patch release.

## Releases

Only the latest `0.x` release line is supported. Releases are cut from `main` after every CI gate passes. Release notes list user-facing changes and name every security fix.

## Becoming a maintainer

Regular contributors who have landed good pull requests and helped others in issues may be invited to become maintainers. A new maintainer gets merge rights and joins the security response for the project. If the project grows to several maintainers, this document will be updated to describe how they share decisions.

## The hosted service

The hosted service at browsergateway.com is run by Browser Gateway Ltd and is separate from this project. The open-source gateway stays MIT licensed and fully usable on its own. Decisions about this repository are made here, in the open, under this document.

## Changes to this document

Changes to this document are made by pull request and approved by the lead maintainer.
