/**
 * Hidden-payload guard (TPD-1900)
 *
 * The 2026 worm hides code far to the right of a real statement, behind a
 * long run of whitespace, in files that run on every build or editor load
 * (postcss.config.mjs in forged commit 0f2a0d5; an extensionless `init`
 * script in a sibling repo). A line that pads past the edge of the screen and
 * then keeps going is never legitimate in this repo's code or config, so any
 * tracked text file containing one fails the suite -- including files with no
 * extension, package.json scripts, workflows and shell scripts. Markdown is
 * skipped (tables legitimately pad).
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
// 60+ characters of ASCII or Unicode whitespace (NBSP, en/em spaces, zero
// width space, ideographic space, BOM), then more content on the same line.
const HIDDEN = /[\s   -​  　﻿]{60,}[^\s   -​  　﻿]/;
const SKIP = /(^|\/)Connekt-main\/|\.md$|\.(png|jpe?g|gif|ico|webp|svg|woff2?|ttf|eot|otf|pdf|zip|gz)$|(^|\/)package-lock\.json$/i;

export function findHiddenPayloads(files: string[], read: (f: string) => string) {
  const hits: string[] = [];
  for (const file of files) {
    const text = read(file);
    if (text.includes('\u0000')) continue; // binary
    text.split(/\r?\n/).forEach((line, i) => {
      if (HIDDEN.test(line)) hits.push(`${file}:${i + 1}`);
    });
  }
  return hits;
}

const tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && !SKIP.test(f) && fs.existsSync(path.join(ROOT, f)));

describe('no code hidden after whitespace', () => {
  it('flags the 0f2a0d5 postcss.config.mjs pattern', () => {
    const forged = `export default config;${' '.repeat(240)}(function(){eval("x")})();`;
    expect(findHiddenPayloads(['postcss.config.mjs'], () => forged)).toEqual([
      'postcss.config.mjs:1',
    ]);
  });

  it('flags Unicode-whitespace padding and extensionless files', () => {
    const nbsp = `module.exports.ENV = ENV;${' '.repeat(80)}require('child_process')`;
    expect(findHiddenPayloads(['init'], () => nbsp)).toEqual(['init:1']);
  });

  it('ignores ordinary code', () => {
    expect(findHiddenPayloads(['a.ts'], () => 'const a = 1;\n    return a;\n')).toEqual([]);
  });

  it('every tracked text file is clean', () => {
    expect(tracked.length).toBeGreaterThan(50);
    expect(
      findHiddenPayloads(tracked, (f) => fs.readFileSync(path.join(ROOT, f), 'utf8')),
    ).toEqual([]);
  });
});
