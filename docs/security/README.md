# Security practices

This repository and its Docker image (`cloudtechy/acctrenewal`) are **public**.
Anything committed here, or baked into an image layer, is readable by anyone.

## Secrets

- Server secrets (`PAYSTACK_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
  `RADIUS_API_PASS`, MikroTik passwords, `WEBHOOK_SECRET`) reach the app
  **only at runtime**, through the server's `env_file`. Never pass them as a
  Docker `ARG`/`ENV`, a compose `build.args` entry or a CI `build-args` value:
  those are stored in the image history.
- Only `NEXT_PUBLIC_*` values may be build-time inputs; they end up in the
  browser bundle anyway.
- Never write a real credential as a fallback
  (`process.env.X_PASSWORD || '...'`). Missing configuration must fail
  closed.
- `deploy-webhook-server.js` refuses to start without a `WEBHOOK_SECRET` of at
  least 32 characters.

`__tests__/security/build-secrets.test.ts` enforces these rules, and CI runs it
before every image build.

## Supply-chain tells

The worm that hit our repositories in 2026 used two tricks. Check for both
before you build or open an unfamiliar branch:

1. **Code hidden after whitespace.** A normal-looking line is followed by a
   long run of spaces, so the payload sits off-screen. It was used in config
   and entry files that run on every build or editor load, such as
   `postcss.config.mjs` and an `init` script.
   `__tests__/security/no-hidden-config-payload.test.ts` scans every tracked
   text file for this.
2. **Forged commits.** A commit copies a real commit's author, date and
   message but changes the content. A committer timezone that differs from the
   author's is a giveaway:
   `git log --format='%h %ai | %ci %s'`.

Protect `master` and `dev/cloudtechy` against force-pushes, and treat any
history rewrite as an incident.

## Reporting

Report suspected compromise privately to the maintainers. Do not open a
public issue. Incident reports are kept in the private tracker, not in this
repository.
