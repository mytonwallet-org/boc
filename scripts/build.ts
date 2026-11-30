import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { buildSync } from 'esbuild';

const SRC = path.join(__dirname, '..', 'src');

// One self-contained file: it can be saved and opened from disk, and its CSP forbids every network request.
export function buildPage(entry = path.join(SRC, 'main.ts'), page = path.join(SRC, 'page.html')): string {
  const bundle = buildSync({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    charset: 'utf8',
    legalComments: 'none',
    inject: [path.join(SRC, 'buffer-shim.js')],
    // tasm reads node:fs only to look up stack signatures, which the page never asks for.
    external: ['node:fs'],
    write: false,
    logLevel: 'silent',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const css = fs.readFileSync(path.join(SRC, 'app.css'), 'utf8');
  return fs.readFileSync(page, 'utf8').replace('/*CSS*/', () => css).replace('/*JS*/', () => js);
}

if (require.main === module) {
  const out = path.join(__dirname, '..', 'dist', 'index.html');
  const html = buildPage();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  console.log(`dist/index.html  ${html.length} bytes  sha256 ${createHash('sha256').update(html).digest('hex')}`);
}
