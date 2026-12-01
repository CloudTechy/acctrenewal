/**
 * Build-secret guard (TPD-1902)
 *
 * Docker build args and ENV lines are recorded in the image's layer history,
 * and cloudtechy/acctrenewal is published publicly on Docker Hub. The live
 * PAYSTACK_SECRET_KEY leaked that way, so server secrets must only ever reach
 * the container at runtime (docker-compose env_file).
 */

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER_SECRETS = ['PAYSTACK_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'PAYSTACK_WEBHOOK_SECRET'];

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The `args:` mapping under a compose service's `build:` block. */
function composeBuildArgs(compose: string): string {
  const match = compose.match(/^\s+args:\s*\n((?:\s{8,}.*\n)+)/m);
  return match ? match[1] : '';
}

describe('server secrets never enter the image', () => {
  const dockerfile = read('Dockerfile');

  it.each(SERVER_SECRETS)('Dockerfile has no ARG or ENV for %s', (secret) => {
    expect(dockerfile).not.toMatch(new RegExp(`^\\s*(ARG|ENV)\\s+${secret}\\b`, 'm'));
  });

  it('build placeholders are obviously fake', () => {
    expect(dockerfile).not.toMatch(/sk_(live|test)_[A-Za-z0-9]{16,}/);
  });

  it.each(['docker-compose.yml', 'docker-compose.prod.yml', 'docker-compose.staging.yml'])(
    '%s passes no server secret as a build arg',
    (file) => {
      const args = composeBuildArgs(read(file));
      for (const secret of SERVER_SECRETS) {
        expect(args).not.toContain(secret);
      }
    },
  );

  it('CI passes no server secret as a build arg', () => {
    const workflow = read('.github/workflows/deploy-simple.yml');
    const buildArgs = workflow.match(/build-args:\s*\|\n((?:\s{12,}.*\n)+)/);
    expect(buildArgs).not.toBeNull();
    for (const secret of SERVER_SECRETS) {
      expect(buildArgs![1]).not.toContain(secret);
    }
  });
});
