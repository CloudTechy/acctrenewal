/**
 * Build-secret guard (TPD-1902)
 *
 * Docker build args and ENV lines are recorded in the image's layer history,
 * and cloudtechy/acctrenewal is published publicly on Docker Hub. The live
 * PAYSTACK_SECRET_KEY leaked that way, so server secrets must only ever reach
 * the container at runtime (docker-compose env_file). The checks fail closed:
 * they look for the secret's name anywhere it could be baked in, rather than
 * trying to parse every syntax that could carry it.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER_SECRETS = [
  'PAYSTACK_SECRET_KEY',
  'PAYSTACK_WEBHOOK_SECRET',
  'SUPABASE_SERVICE_ROLE_KEY',
  'RADIUS_API_PASS',
  'WEBHOOK_SECRET',
  'VPS_PASSWORD',
];
// The only acceptable non-comment mention in a Dockerfile: a RUN-scoped
// placeholder such as `PAYSTACK_SECRET_KEY=sk_build_time_placeholder`.
const PLACEHOLDER = /^[A-Z_]+=[A-Za-z_-]*placeholder\b/;

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const rootFiles = (re: RegExp) => fs.readdirSync(ROOT).filter((f) => re.test(f));

/** Every `NAME` in `${{ secrets.NAME }}` inside any build-args block. */
export function buildArgSecrets(workflow: string): string[] {
  const names: string[] = [];
  const lines = workflow.split(/\r?\n/);
  const indentOf = (line: string) => line.length - line.trimStart().length;
  lines.forEach((line, i) => {
    const head = line.match(/^(\s*)build-args:(.*)$/);
    if (!head) return;
    // The key's own line (inline value) plus every deeper-indented line.
    const block = [head[2]];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() && indentOf(lines[j]) <= head[1].length) break;
      block.push(lines[j]);
    }
    for (const m of block.join('\n').matchAll(/secrets\.([A-Za-z0-9_]+)/g)) names.push(m[1]);
  });
  return names;
}

/** Lines of a Dockerfile (continuations joined) that mention `secret` outside a comment or placeholder. */
export function dockerfileLeaks(dockerfile: string, secret: string): string[] {
  const logical = dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  return logical.filter((line) => {
    const code = line.trim();
    if (!code || code.startsWith('#')) return false;
    const mentions = code.match(new RegExp(`\\b${secret}\\b[^\\s]*`, 'gi')) || [];
    // Placeholders are only acceptable scoped to a single RUN command.
    const isRun = /^RUN\s/i.test(code);
    return mentions.some((m) => !(isRun && PLACEHOLDER.test(m)));
  });
}

describe('server secrets never enter the image', () => {
  const dockerfiles = rootFiles(/^Dockerfile(\..+)?$/);

  it('finds the Dockerfiles', () => {
    expect(dockerfiles).toContain('Dockerfile');
  });

  it.each(SERVER_SECRETS)('no Dockerfile bakes %s into a layer', (secret) => {
    for (const file of dockerfiles) {
      expect({ file, leaks: dockerfileLeaks(read(file), secret) }).toEqual({ file, leaks: [] });
    }
  });

  it('Dockerfile guard catches lower-case and continued instructions', () => {
    expect(dockerfileLeaks('arg PAYSTACK_SECRET_KEY', 'PAYSTACK_SECRET_KEY')).toHaveLength(1);
    expect(
      dockerfileLeaks('ENV NODE_ENV=production \\\n  PAYSTACK_SECRET_KEY=$X', 'PAYSTACK_SECRET_KEY'),
    ).toHaveLength(1);
    expect(
      dockerfileLeaks('RUN PAYSTACK_SECRET_KEY=sk_build_time_placeholder npm run build', 'PAYSTACK_SECRET_KEY'),
    ).toHaveLength(0);
    expect(dockerfileLeaks('ARG PAYSTACK_SECRET_KEY=x_placeholder', 'PAYSTACK_SECRET_KEY')).toHaveLength(1);
  });

  it.each(['docker-compose.yml', 'docker-compose.prod.yml', 'docker-compose.staging.yml'])(
    '%s never names a server secret (runtime secrets come from env_file)',
    (file) => {
      const compose = read(file);
      for (const secret of SERVER_SECRETS) {
        expect({ secret, found: new RegExp(`\\b${secret}\\b`).test(compose) }).toEqual({
          secret,
          found: false,
        });
      }
    },
  );

  it('CI passes only NEXT_PUBLIC_* secrets as build args', () => {
    const names = buildArgSecrets(read('.github/workflows/deploy-simple.yml'));
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !n.startsWith('NEXT_PUBLIC_'))).toEqual([]);
  });

  it('CI guard sees every build-args block', () => {
    const wf = [
      '      - uses: docker/build-push-action@v5',
      '        with:',
      '          build-args: |',
      '            NEXT_PUBLIC_A=${{ secrets.NEXT_PUBLIC_A }}',
      '      - uses: docker/build-push-action@v5',
      '        with:',
      '          build-args: |',
      '            PAYSTACK_SECRET_KEY=${{ secrets.PAYSTACK_SECRET_KEY }}',
      '',
    ].join('\n');
    expect(buildArgSecrets(wf)).toEqual(['NEXT_PUBLIC_A', 'PAYSTACK_SECRET_KEY']);
  });
});

describe('no live credential is hard-coded as an env fallback', () => {
  const SOURCES = ['src', 'scripts'];
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(rel);
      return /\.(c|m)?[jt]sx?$/.test(e.name) ? [rel] : [];
    });
  const files = [
    ...SOURCES.flatMap(walk),
    ...rootFiles(/\.(c|m)?js$/),
  ];
  const FALLBACK = /process\.env\.([A-Z0-9_]*(PASS|PASSWORD|SECRET|TOKEN))\s*\|\|\s*(['"`])([^'"`]+)\3/g;

  it('secret-looking env vars have no literal fallback', () => {
    const hits: string[] = [];
    for (const file of files) {
      for (const m of read(file).matchAll(FALLBACK)) hits.push(`${file}: ${m[1]}`);
    }
    expect(hits).toEqual([]);
  });
});

describe('no credential literal is committed', () => {
  // A value that is obviously not a real credential.
  const FAKE = /^$|your|example|placeholder|changeme|dummy|invalid|redacted|xxx|<|\*{3}|\$\{|process\.env/i;
  const SKIP =
    /(^|\/)(Connekt-main|__tests__)\/|\.md$|package-lock\.json$|\.(png|jpe?g|gif|ico|webp|svg|woff2?|ttf|eot|otf|pdf)$/i;
  // Any key ending in pass/password/passwd/secret/api_key, camelCase included
  // (wifiPassword, routerPassword, adminPass, apiSecret).
  const LITERAL = /\b(\w*(?:pass(?:word|wd)?|secret|api_?key))\b\s*[:=]\s*(['"`])([^'"`]{6,})\2/gi;
  const ENV_LINE = /^([A-Z0-9_]*(PASS|PASSWORD|SECRET|TOKEN|SERVICE_ROLE_KEY))=(.*)$/gm;

  const tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !SKIP.test(f) && fs.existsSync(path.join(ROOT, f)));

  it('tracked files carry no password/secret literal', () => {
    const hits: string[] = [];
    for (const file of tracked) {
      const text = read(file);
      if (text.includes('\u0000')) continue; // binary
      for (const m of text.matchAll(LITERAL)) if (!FAKE.test(m[3])) hits.push(`${file}: ${m[1]}`);
      if (/example/i.test(file)) {
        for (const m of text.matchAll(ENV_LINE)) if (!FAKE.test(m[3].trim())) hits.push(`${file}: ${m[1]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
