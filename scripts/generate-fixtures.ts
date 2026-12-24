#!/usr/bin/env ts-node
/**
 * CLI script to generate local deterministic fixtures for Trellis API testing.
 *
 * Usage:
 *   npx ts-node scripts/generate-fixtures.ts [--seed=42] [--output=filepath.json] [--pretty]
 */

import * as fs from 'fs';
import * as path from 'path';
import { generateFixtures } from '../src/testing/fixtures/fixture-generator';
import {
  generateRareFailureFixtures,
  RareFailureScenario,
  validateRareFailureDataset,
} from '../src/testing/fixtures/rare-failure-fixture-generator';

interface CliOptions {
  seed: number | string;
  output?: string;
  pretty: boolean;
  rareFailures: boolean;
  scenarios?: RareFailureScenario[];
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  let seed: number | string = 42;
  let output: string | undefined;
  let pretty = true;
  let rareFailures = false;
  let scenarios: RareFailureScenario[] | undefined;

  for (const arg of args) {
    if (arg.startsWith('--seed=')) {
      const rawSeed = arg.slice('--seed='.length);
      const parsedSeed = Number(rawSeed);
      if (rawSeed.length > 0 && Number.isInteger(parsedSeed)) {
        seed = parsedSeed;
      } else {
        seed = rawSeed;
      }
    } else if (arg.startsWith('--output=')) {
      output = arg.slice('--output='.length);
    } else if (arg === '--compact') {
      pretty = false;
    } else if (arg === '--rare-failures') {
      rareFailures = true;
    } else if (arg.startsWith('--scenarios=')) {
      const raw = arg.slice('--scenarios='.length);
      scenarios = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as RareFailureScenario[];
    }
  }

  return { seed, output, pretty, rareFailures, scenarios };
}

function main(): void {
  const options = parseArgs();
  const dataset = options.rareFailures
    ? generateRareFailureFixtures({ seed: options.seed, scenarios: options.scenarios })
    : generateFixtures({ seed: options.seed });

  if (options.rareFailures) {
    const violations = validateRareFailureDataset(
      dataset as ReturnType<typeof generateRareFailureFixtures>,
    );
    if (violations.length > 0) {
      console.error(`[Fixtures] Rare-failure invariant violations:\n- ${violations.join('\n- ')}`);
      process.exit(1);
    }
  }

  const jsonContent = options.pretty
    ? JSON.stringify(dataset, null, 2)
    : JSON.stringify(dataset);

  if (options.output) {
    const targetPath = path.resolve(process.cwd(), options.output);
    const parentDir = path.dirname(targetPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(targetPath, jsonContent, 'utf-8');
    console.log(
      `[Fixtures] Deterministic ${options.rareFailures ? 'rare-failure ' : ''}dataset (seed=${options.seed}) written to ${targetPath}`,
    );
  } else {
    console.log(jsonContent);
  }
}

if (require.main === module) {
  main();
}
