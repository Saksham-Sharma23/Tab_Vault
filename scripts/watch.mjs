#!/usr/bin/env node
/**
 * Rebuilds `dist/` whenever a source file changes.
 *
 * `npm run dev` starts Vite's dev server with HMR, which is the right tool for iterating on
 * the UI. It is NOT the same thing as this: the dev server serves modules from memory, so
 * `dist/` goes stale the moment you use it, and `dist/` is what you actually load into
 * Chrome, what `npm run test:e2e` drives, and what you eventually package.
 *
 * This keeps `dist/` honest instead. Two processes, run together:
 *
 *   - `vite build --watch` rebuilds the bundle on every change.
 *   - `tsc --noEmit --watch` typechecks in parallel.
 *
 * Both are needed because `vite build` does NOT typecheck — esbuild strips types without
 * reading them. `npm run build` pairs the two for exactly this reason, and a watch mode that
 * quietly dropped the typecheck would let broken types reach a dist you are about to load.
 *
 * Type errors are reported but never block the rebuild: while you are mid-edit a transient
 * error is normal, and refusing to rebuild would leave you reloading a stale extension while
 * wondering why your change did nothing.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// npm ships as a .cmd shim on Windows, which needs a shell to resolve.
const isWindows = process.platform === 'win32';

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function stamp() {
  return c.dim(new Date().toLocaleTimeString());
}

/**
 * Whether types were clean as of the last completed check.
 *
 * `null` means a check is in flight, and the build banner says so rather than reporting the
 * previous run's verdict — a rebuild almost always finishes before tsc does, so reusing the
 * stale value would print a confident "OK" over an error that is about to appear.
 */
let typesOk = true;
let builds = 0;

/** eslint-disable-next-line no-control-regex — matching escape codes is the whole point. */
const ANSI = /\[[0-9;]*m/g;

function stripAnsi(line) {
  return line.replace(ANSI, '');
}

function run(name, args, onLine) {
  const child = spawn(isWindows ? 'npx.cmd' : 'npx', args, {
    cwd: root,
    shell: isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const feed = (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      const text = line.replace(/\r$/, '').trimEnd();
      // Hand the matcher a plain copy alongside the coloured one. `tsc --pretty` wraps even
      // the words "error TS2322" in escape codes, so matching the raw line silently misses
      // every diagnostic while still catching the squiggles underneath them.
      if (text) onLine(text, stripAnsi(text));
    }
  };

  child.stdout.on('data', feed);
  child.stderr.on('data', feed);

  child.on('exit', (code) => {
    // A watcher exiting on its own means something is wrong; without this the script would
    // sit there looking healthy while half of it was dead.
    if (code !== 0 && !shuttingDown) {
      console.error(`\n${c.red(`${name} exited unexpectedly (code ${code}).`)}`);
      shutdown(code ?? 1);
    }
  });

  return child;
}

console.log(`${c.bold('Tab Vault')} — watching for changes\n`);
console.log(c.dim('  dist/     rebuilt on every save'));
console.log(c.dim('  types     checked in parallel (never blocks the build)'));
console.log(c.dim('  Chrome    reload the extension at chrome://extensions to pick up a build'));
console.log(c.dim('  stop      Ctrl+C\n'));

const build = run('vite', ['vite', 'build', '--watch'], (line, plain) => {
  // Vite prints a lot of per-chunk noise on every rebuild; surface only the outcome.
  if (/built in/i.test(plain)) {
    builds += 1;
    const status =
      typesOk === null
        ? c.dim('checking types…')
        : typesOk
          ? c.green('types OK')
          : c.yellow('TYPE ERRORS — see above');
    console.log(`${stamp()} ${c.green('✓')} dist/ rebuilt  ${status}  ${c.dim(`(#${builds})`)}`);
    return;
  }
  if (/^\s*(error|✗)/i.test(plain) || /\[vite\]/i.test(plain)) {
    console.log(`${stamp()} ${c.red(plain)}`);
  }
});

const types = run(
  'tsc',
  // `--preserveWatchOutput` stops tsc clearing the screen and wiping the build log with it.
  ['tsc', '--noEmit', '--watch', '--preserveWatchOutput', '--pretty'],
  (line, plain) => {
    const done = plain.match(/Found (\d+) error/);
    if (done) {
      const count = Number(done[1]);
      typesOk = count === 0;
      console.log(
        count === 0
          ? `${stamp()} ${c.green('✓')} types clean`
          : `${stamp()} ${c.red('✗')} ${count} type error${count === 1 ? '' : 's'}`,
      );
      return;
    }
    // A new compilation starting means the previous verdict no longer applies.
    if (/Starting (incremental )?compilation/i.test(plain) || /File change detected/i.test(plain)) {
      typesOk = null;
      return;
    }

    // Real diagnostics only. The message line carries the actual explanation, so it matters
    // more than the squiggles that follow it.
    if (/error TS\d+/.test(plain) || /^\s*\d+\s/.test(plain) || /~~~/.test(plain)) {
      console.log(`  ${line}`);
    }
  },
);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [build, types]) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => {
  console.log(`\n${c.dim('stopped watching')}`);
  shutdown(0);
});
process.on('SIGTERM', () => shutdown(0));
