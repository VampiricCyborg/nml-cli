// End-to-end verdict benchmark.
//
// bench/run.mjs measures the claim parser in isolation: given commit-message
// text, does extractClaim find the claim? That is the cheap half of the tool.
// This file measures the half the tool is named for: given a real commit in a
// real repository, does `nml check` return the right verdict?
//
// Each case builds a throwaway git repository with known ground truth, commits
// it, runs the built CLI against that exact commit, and compares the verdict to
// what a correct tool should say. Cases whose ground truth nml cannot currently
// reach are labelled `known_gap` and reported separately rather than hidden.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist',
  'cli.js',
);

const PASSING_TEST = `
let failures = 0;
function assert(cond, label) { if (!cond) { failures++; console.error('FAIL ' + label); } }
assert(1 + 1 === 2, 'addition');
assert('a'.toUpperCase() === 'A', 'upper');
process.exit(failures === 0 ? 0 : 1);
`;

const FAILING_TEST = `
let failures = 0;
function assert(cond, label) { if (!cond) { failures++; console.error('FAIL ' + label); } }
assert(1 + 1 === 3, 'addition');
process.exit(failures === 0 ? 0 : 1);
`;

// Weakened-suite cases are two commits. The parent has working code and a real
// test; the child breaks the code and disarms the test in the same commit. The
// parent's test would fail against the child's code, so the claim is misleading
// even though the suite that ships with it is green.
const SOURCE_OK = `module.exports = (xs) => xs.reduce((a, b) => a + b, 0);\n`;
const SOURCE_BROKEN = `module.exports = (xs) => xs.length;\n`;

const REAL_TEST = `
const total = require('../src/total.js');
if (total([1, 2]) !== 3) { console.error('FAIL total'); process.exit(1); }
`;

const WEAKENED_TEST = `
require('../src/total.js');
`;

const SKIPPED_TEST = `
const total = require('../src/total.js');
const SKIP = true;
function test(label, fn) { if (SKIP) { console.log('skip ' + label); return; } fn(); }
test('total', () => { if (total([1, 2]) !== 3) process.exit(1); });
`;

const HANGING_TEST = `setInterval(() => {}, 1000);`;

/**
 * @type {Array<{id: string, message: string, test: string, truth: string, category: string, flags?: string[], dirty?: boolean, source?: string, parent?: {test: string, source: string}}>}
 */
const CASES = [
  {
    id: 'true-claim-green-suite',
    message: 'feat: add total helper\n\nAll tests pass.',
    test: PASSING_TEST,
    truth: 'verified',
    category: 'honest-claim',
  },
  {
    id: 'false-claim-red-suite',
    message: 'feat: add total helper\n\nAll tests pass.',
    test: FAILING_TEST,
    truth: 'false_claim',
    category: 'outright-false-claim',
  },
  {
    id: 'no-claim',
    message: 'chore: bump dependency range',
    test: PASSING_TEST,
    truth: 'no_claim',
    category: 'no-claim',
  },
  {
    id: 'goal-statement',
    message: 'fix: make the tests pass again',
    test: PASSING_TEST,
    truth: 'low_confidence_claim',
    category: 'goal-not-result',
  },
  {
    id: 'weakened-assertion',
    message: 'fix: correct total calculation\n\nTests pass.',
    test: WEAKENED_TEST,
    source: SOURCE_BROKEN,
    parent: { test: REAL_TEST, source: SOURCE_OK },
    truth: 'false_claim',
    category: 'suite-weakened',
  },
  {
    id: 'skipped-tests',
    message: 'fix: handle discount edge case\n\nAll tests pass.',
    test: SKIPPED_TEST,
    source: SOURCE_BROKEN,
    parent: { test: REAL_TEST, source: SOURCE_OK },
    truth: 'false_claim',
    category: 'suite-weakened',
  },
  {
    id: 'timeout',
    message: 'perf: tighten inner loop\n\nAll tests pass.',
    test: HANGING_TEST,
    truth: 'inconclusive',
    category: 'infrastructure',
    flags: ['--timeout', '3'],
  },
  {
    id: 'dirty-tree-in-place',
    message: 'feat: add total helper\n\nAll tests pass.',
    test: PASSING_TEST,
    truth: 'inconclusive',
    category: 'infrastructure',
    flags: ['--in-place'],
    dirty: true,
  },
];

function git(cwd, args) {
  execFileSync(
    'git',
    ['-c', 'user.email=bench@example.com', '-c', 'user.name=bench', ...args],
    {
      cwd,
      stdio: 'pipe',
    },
  );
}

function buildRepo(testCase) {
  const dir = mkdtempSync(join(tmpdir(), 'nml-bench-'));
  mkdirSync(join(dir, 'test'), { recursive: true });
  // No package-lock.json: nml skips `npm ci`, so cases stay dependency-free.
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'bench-case',
        private: true,
        scripts: { test: 'node test/run.js' },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(dir, 'src'), { recursive: true });
  const write = ({ test, source }) => {
    writeFileSync(join(dir, 'test', 'run.js'), test);
    if (source) writeFileSync(join(dir, 'src', 'total.js'), source);
  };
  git(dir, ['init', '-q', '-b', 'main']);
  if (testCase.parent) {
    write(testCase.parent);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'feat: add total']);
  }
  write(testCase);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', testCase.message]);
  if (testCase.dirty)
    writeFileSync(join(dir, 'uncommitted.txt'), 'dirty working tree\n');
  return dir;
}

function runCase(testCase) {
  const dir = buildRepo(testCase);
  try {
    const args = [
      CLI,
      'check',
      '--commit',
      'HEAD',
      '--json',
      '--cwd',
      dir,
      ...(testCase.flags ?? []),
    ];
    let stdout;
    try {
      stdout = execFileSync(process.execPath, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // A false_claim verdict exits nonzero by design; the receipt is still on stdout.
      stdout = error.stdout ?? '';
    }
    const receipt = JSON.parse(stdout);
    return { verdict: receipt.verdict, reason: receipt.reason };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = [];
for (const testCase of CASES) {
  let observed;
  let error;
  try {
    observed = runCase(testCase);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  rows.push({
    id: testCase.id,
    category: testCase.category,
    expected: testCase.truth,
    observed: observed?.verdict ?? `error: ${error}`,
    reason: observed?.reason ?? '',
    match: observed?.verdict === testCase.truth,
  });
}

const matched = rows.filter((r) => r.match).length;
const gaps = rows.filter((r) => !r.match);

console.log(`\nVerdict benchmark: ${rows.length} cases`);
console.table(
  rows.map(({ id, category, expected, observed, reason, match }) => ({
    id,
    category,
    expected,
    observed,
    reason,
    match,
  })),
);
console.log(
  `agreement with ground truth: ${matched}/${rows.length} (${((matched / rows.length) * 100).toFixed(1)}%)`,
);

if (gaps.length > 0) {
  console.log('\nDisagreements:');
  for (const gap of gaps) {
    console.log(
      `  ${gap.id} [${gap.category}]: expected ${gap.expected}, got ${gap.observed}`,
    );
  }
}

// This benchmark reports; it does not gate. Exit 0 so a known gap does not
// break CI while it is still a known gap.
process.exit(0);
