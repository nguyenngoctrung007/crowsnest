import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;

// Recursively lists source files under a root-relative folder.
// Returns [] when the folder does not exist yet.
function listFiles(relDir: string): string[] {
  const abs = path.join(root, relDir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs)) {
    const full = path.join(abs, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFiles(path.join(relDir, entry)));
    } else if (SOURCE_EXT.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

// Extracts module specifiers from static imports/exports, side-effect imports and dynamic import().
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?[^;'"`]*?\bfrom\s*(['"])([^'"]+)\1/g;
  const sideEffectRe = /\bimport\s*(['"])([^'"]+)\1/g;
  const dynamicRe = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  for (const re of [staticRe, sideEffectRe, dynamicRe]) {
    for (const m of source.matchAll(re)) specs.push(m[2]);
  }
  return specs;
}

// Matches an import specifier that names the adapters folder, including bare
// `../adapters` and `../adapters/index`, but not names like `adapters-utils`.
const ADAPTER_SPEC = /(^|\/)adapters(\/|$)/;

function isAdapterSpecifier(spec: string): boolean {
  return ADAPTER_SPEC.test(spec);
}

test('adapter specifier matcher', () => {
  for (const spec of ['../adapters', '../adapters/index', '../adapters/claude/x.ts', '../../src/adapters', './adapters/x']) {
    assert.equal(isAdapterSpecifier(spec), true, spec);
  }
  for (const spec of ['adapters-utils', './myadapters/x', '../core/adapter', 'node:fs']) {
    assert.equal(isAdapterSpecifier(spec), false, spec);
  }
});

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

test('core imports nothing outside core', () => {
  const coreDir = path.join(root, 'src', 'core');
  const violations: string[] = [];
  for (const file of listFiles(path.join('src', 'core'))) {
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.') && isInside(path.resolve(path.dirname(file), spec), coreDir)) continue;
      violations.push(`${path.relative(root, file)} imports "${spec}"`);
    }
  }
  assert.deepEqual(violations, []);
});

test('server and web never import adapters', () => {
  const files = [...listFiles(path.join('src', 'server')), ...listFiles(path.join('web', 'src'))];
  const violations: string[] = [];
  for (const file of files) {
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (isAdapterSpecifier(spec)) violations.push(`${path.relative(root, file)} imports "${spec}"`);
    }
  }
  assert.deepEqual(violations, []);
});

test('no runtime dependencies', () => {
  // readFileSync throws when package.json is missing, so the test fails rather than passing silently.
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test('never references session key files', () => {
  const allowed = path.normalize(path.join('src', 'adapters', 'claude', 'sessions.ts'));
  const violations: string[] = [];
  for (const file of listFiles('src')) {
    if (path.normalize(path.relative(root, file)) === allowed) continue;
    const text = readFileSync(file, 'utf8');
    if (text.includes(".key'") || text.includes('.key"')) {
      violations.push(path.relative(root, file));
    }
  }
  assert.deepEqual(violations, []);
});
