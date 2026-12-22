#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const sourceDir = path.join(root, 'src');
const template = fs.readFileSync(path.join(root, '.env.example'), 'utf8');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [file]
      : [];
  });
}

const used = new Set();
for (const file of sourceFiles(sourceDir)) {
  const source = fs.readFileSync(file, 'utf8');
  const patterns = [
    /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g,
    /\bprocess\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
    /\.(?:get|getOrThrow)(?:<[^>]+>)?\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) used.add(match[1]);
  }
}
// npm sets this built-in variable; it is not an application setting.
used.delete('npm_package_version');

const documented = new Map();
for (const match of template.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/gm)) {
  documented.set(match[1], (documented.get(match[1]) || 0) + 1);
}
const missing = [...used].filter((key) => !documented.has(key)).sort();
const duplicates = [...documented].filter(([, count]) => count > 1).map(([key]) => key).sort();
if (missing.length || duplicates.length) {
  if (missing.length) console.error(`Missing from .env.example (${missing.length}): ${missing.join(', ')}`);
  if (duplicates.length) console.error(`Duplicate keys in .env.example: ${duplicates.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`Environment template covers ${used.size} application variables without duplicate keys.`);
}
