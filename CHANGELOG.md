# Changelog

## 0.1.0 — 2026-07-30

Initial release.

- Give each Pi session and concurrent runtime a private MCPorter daemon lane.
- Keep lane identity stable across `/reload`.
- Store lanes beneath a user-owned `0700` runtime directory on macOS and Linux.
- Hash session identities before using them in filesystem paths.
- Restrict lane injection to Pi's local built-in Bash tool and fail closed when its provenance or secure runtime directory cannot be verified.
