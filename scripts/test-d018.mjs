#!/usr/bin/env node
/**
 * D018 regression tests. Run with `node --test scripts/test-d018.mjs`.
 * Set RENOVATE_DIST_DIR to Renovate 45.43.1's dist directory to also exercise
 * its package-rule and version-filter APIs and the replay's receipt.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = process.env.RENOVATE_DIST_DIR;
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const defaultPreset = readJson('default.json');
const rule = defaultPreset.packageRules.find((r) => r.matchDepNames?.includes('python'));

test('the global cap is scoped to the python dependency name', () => {
  assert.ok(rule, 'missing Python rule');
  assert.deepEqual(rule.matchDepNames, ['python']);
  assert.deepEqual(Object.keys(rule).filter((key) => key.startsWith('match')), ['matchDepNames']);
  assert.match(rule.allowedVersions, /^\/.+\/$/);
});

test('the allowed version pattern respects line and suffix boundaries', () => {
  assert.ok(rule, 'missing Python rule');
  assert.match(rule.allowedVersions, /^\/.+\/$/);
  const pattern = new RegExp(rule.allowedVersions.slice(1, -1));
  for (const version of ['3.0', '3.9.20', '3.10.0', '3.13', '3.14', '3.14.99',
    '3.14-slim', '3.14.11-slim', '3.14.11-alpine']) {
    assert.match(version, pattern, `${version} should be allowed`);
  }
  for (const version of ['2.14', '4.0', '3.15', '3.15.0rc1', '3.15.0-slim',
    '3.140', '3.149.1', '3.150', '13.14.1', 'v3.14.1']) {
    assert.doesNotMatch(version, pattern, `${version} should be excluded`);
  }
});

test('the replay rejects missing required arguments', () => {
  for (const args of [[], [root]]) {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/replay-d018.mjs'), ...args], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: node scripts\/replay-d018\.mjs/);
  }
});

const integration = runtime ? {} : { skip: 'set RENOVATE_DIST_DIR to run Renovate API tests' };

async function renovate() {
  const load = (name) => import(pathToFileURL(path.join(runtime, name)).href);
  process.env.LOG_LEVEL = 'error';
  const { init } = await load('logger/index.js');
  await init();
  return {
    ...(await load('util/package-rules/index.js')),
    ...(await load('config/utils.js')),
    ...(await load('config/defaults.js')),
    ...(await load('workers/repository/process/lookup/filter.js')),
    versioning: await load('modules/versioning/index.js'),
  };
}

test('Renovate applies the cap across managers without affecting other names', integration, async () => {
  const { applyPackageRules, mergeChildConfig, getConfig } = await renovate();
  const config = mergeChildConfig(getConfig(), defaultPreset);
  for (const dep of [
    { manager: 'mise', depName: 'python', packageName: 'python/cpython', datasource: 'github-tags' },
    { manager: 'pyenv', depName: 'python', packageName: 'python', datasource: 'docker' },
    { manager: 'dockerfile', depName: 'python', packageName: 'python', datasource: 'docker' },
    { manager: 'github-actions', depName: 'python', packageName: 'actions/python-versions', datasource: 'github-releases' },
    { manager: 'pep621', depName: 'python', packageName: 'python', datasource: 'python-version' },
  ]) {
    const actual = await applyPackageRules({ ...config, ...dep });
    assert.equal(actual.allowedVersions, rule.allowedVersions, dep.manager);
  }
  for (const name of ['node', 'python3', 'python-tools', 'docker.io/library/python']) {
    const actual = await applyPackageRules({ ...config, manager: 'dockerfile', depName: name,
      packageName: name, datasource: 'docker' });
    assert.equal(actual.allowedVersions ?? null, null, name);
  }
});

test('Renovate retains Docker patches and blocks later Python lines', integration, async () => {
  const { applyPackageRules, mergeChildConfig, getConfig, filterVersions, versioning } = await renovate();
  const config = await applyPackageRules({ ...mergeChildConfig(getConfig(), defaultPreset),
    manager: 'dockerfile', depName: 'python', packageName: 'python', datasource: 'docker',
    versioning: 'docker' });
  const releases = ['3.14.2-slim', '3.14.3-slim', '3.14.11-slim', '3.15.0-slim', '3.15.3-slim'];
  const result = filterVersions({ ...config, ignoreUnstable: true, respectLatest: false },
    '3.14.2-slim', null, releases.map((version) => ({ version })), versioning.get('docker'));
  assert.deepEqual(result.map(({ version }) => version), ['3.14.3-slim', '3.14.11-slim']);
});

test('stack rules override the global cap only for their intended dependencies', integration, async () => {
  const { applyPackageRules, mergeChildConfig, getConfig } = await renovate();
  const base = mergeChildConfig(getConfig(), defaultPreset);
  const scenarios = [
    ['presets/ansible.json', { manager: 'mise', depName: 'python', packageName: 'python/cpython', datasource: 'github-tags' }, '<3.14.0'],
    ['presets/ansible.json', { manager: 'pyenv', depName: 'python', packageName: 'python', datasource: 'docker' }, rule.allowedVersions],
    ['presets/python-mcp.json', { manager: 'mise', depName: 'python', packageName: 'python/cpython', datasource: 'github-tags' }, '<3.14.0'],
    ['presets/python-mcp.json', { manager: 'pyenv', depName: 'python', packageName: 'python', datasource: 'docker' }, '<=3.13'],
    ['presets/python-mcp.json', { manager: 'pep621', depName: 'python', packageName: 'python', depType: 'requires-python', datasource: 'python-version' }, '<3.14'],
    ['presets/python-mcp.json', { manager: 'github-actions', depName: 'python', packageName: 'actions/python-versions', datasource: 'github-releases' }, rule.allowedVersions],
  ];
  for (const [preset, dep, expected] of scenarios) {
    const config = mergeChildConfig(base, readJson(preset));
    const actual = await applyPackageRules({ ...config, ...dep });
    assert.equal(actual.allowedVersions, expected, `${preset}: ${dep.manager}`);
  }
});

test('the global cap preserves mise patch grouping and automerge policy', integration, async () => {
  const { applyPackageRules, mergeChildConfig, getConfig } = await renovate();
  const base = mergeChildConfig(mergeChildConfig(getConfig(), readJson('presets/mise.json')), defaultPreset);
  const result = await applyPackageRules({ ...base, manager: 'mise', depName: 'python',
    packageName: 'python/cpython', datasource: 'github-tags', updateType: 'patch' });
  assert.equal(result.allowedVersions, rule.allowedVersions);
  assert.equal(result.groupSlug, 'mise-runtimes');
  assert.equal(result.automerge, true);
  assert.equal(result.minimumReleaseAge, '3 days');
});

test('the replay writes an independently verifiable receipt to the requested path', integration, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'd018-test-'));
  try {
    const receiptPath = path.join(temp, 'receipt.json');
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/replay-d018.mjs'), runtime, root, receiptPath],
      { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /24 cases, all assertions passed/);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.decision, 'D018');
    assert.equal(receipt.generatedBy, 'scripts/replay-d018.mjs');
    assert.equal(receipt.renovateVersion, JSON.parse(fs.readFileSync(path.join(runtime, '..', 'package.json'), 'utf8')).version);
    assert.deepEqual(Object.keys(receipt.inputs).sort(), ['default.json', 'presets/ansible.json',
      'presets/github-actions-security.json', 'presets/mise.json', 'presets/python-mcp.json', 'presets/python.json'].sort());
    for (const [file, digest] of Object.entries(receipt.inputs)) {
      assert.equal(digest, createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), file);
    }
    assert.equal(receipt.cases.length, 24);
    const find = (consumer, dep) => receipt.cases.find((item) => item.consumer === consumer && item.dep === dep);
    assert.deepEqual(find('root', 'mise-on-3.15').offered, []);
    assert.deepEqual(find('root', 'dockerfile-patch-tag').offered, ['3.14.3-slim', '3.14.11-slim']);
    assert.deepEqual(find('mcp', 'dockerfile-patch-tag').offered, []);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
