import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import manifest from '../package.json';
// Build a prebuilt artifact for `scout extensions install dev <directory>`.
const output = resolve(process.argv[2] ?? 'dist/dev');
mkdirSync(join(output, 'bin'), { recursive: true });
// Bun names each source in a comment relative to the working folder. Build
// from the package, so those comments never carry a local path.
process.chdir(resolve(import.meta.dir, '..'));
const result = await Bun.build({ entrypoints: ['src/main.ts'], target: 'bun', format: 'esm', outdir: join(output, 'bin'), naming: 'scout-dev', minify: false });
if (!result.success) throw new AggregateError(result.logs, 'dev artifact build failed');
chmodSync(join(output, 'bin/scout-dev'), 0o755);
copyFileSync(resolve(import.meta.dir, '../README.md'), join(output, 'README.md'));
const completion = ['worktree', 'winddown', 'workspace', 'new', 'ls', 'path', 'rm', 'park', 'sweep', 'list', 'gc', 'status', 'retire',
  '--older-than', '--repo', '--project', '--base', '--apply', '--dry-run', '--ask', '--no-push', '--no-fetch', '--offline', '--json', '--message', '--help', '--version'];
writeFileSync(join(output, 'extension.json'), JSON.stringify({ api: 1, name: 'dev', version: manifest.version, summary: 'Agent development loop: worktrees, wind-down and workspace setup', command: 'bin/scout-dev', docs: 'README.md', completion }, null, 2) + '\n', { mode: 0o644 });
console.log(output);
