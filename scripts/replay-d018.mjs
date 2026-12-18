#!/usr/bin/env node
/**
 * D018 replay: the shared Python 3.14 line cap in default.json.
 *
 * For each consumer shape and each manager that extracts a `python` runtime dependency, this applies the
 * presets' package rules with Renovate's own applyPackageRules, then filters a fixed release list with Renovate's
 * own filterVersions and the versioning that manager uses. It writes the receipt itself; nothing is hand-copied.
 *
 * It does not run extraction, datasource lookups, branch grouping, or the dashboard.
 *
 * Usage: node scripts/replay-d018.mjs <renovate-dist-dir> <renovate-config-repo-root> [receipt-path]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const [runtime, root, receiptArg] = process.argv.slice(2);
if (!runtime || !root) {
  console.error(
    'Usage: node scripts/replay-d018.mjs <renovate-dist-dir> <renovate-config-repo-root> [receipt-path]',
  );
  process.exit(1);
}
const receiptPath =
  receiptArg ?? path.join(root, 'sources/evaluate/2026-12-18-d018-python-line-receipt.json');
const load = (rel) => import(pathToFileURL(path.join(runtime, rel)).href);
const { init: initLogger } = await load('logger/index.js');
process.env.LOG_LEVEL = 'error';
await initLogger();
const { applyPackageRules } = await load('util/package-rules/index.js');
const { mergeChildConfig } = await load('config/utils.js');
const { getConfig } = await load('config/defaults.js');
const { filterVersions } = await load('workers/repository/process/lookup/filter.js');
const versioning = await load('modules/versioning/index.js');
const renovateVersion = JSON.parse(
  fs.readFileSync(path.join(runtime, '..', 'package.json'), 'utf8'),
).version;

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const sha256File = (rel) =>
  createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');

function base() {
  const d = readJson('default.json');
  const { extends: _ignored, ...own } = d;
  const gha = readJson('presets/github-actions-security.json');
  const mise = readJson('presets/mise.json');
  // default.json's own keys and packageRules come after everything it extends.
  return mergeChildConfig(getConfig(), mergeChildConfig(mergeChildConfig(gha, mise), own));
}
const strip = (preset) => {
  const { extends: _ignored, ...own } = preset;
  return own;
};
const consumers = {
  // Extends only the root preset (Omni-Scale, mothership-gitops, lab-operations, .github).
  root: () => base(),
  // Root, then python.json, then ansible.json (Virgo-Core's renovate.json order).
  ansible: () =>
    [readJson('presets/python.json'), readJson('presets/ansible.json')]
      .map(strip)
      .reduce((cfg, p) => mergeChildConfig(cfg, p), base()),
  // Root, then python-mcp.json (which itself extends python.json).
  mcp: () =>
    [readJson('presets/python.json'), readJson('presets/python-mcp.json')]
      .map(strip)
      .reduce((cfg, p) => mergeChildConfig(cfg, p), base()),
};

// Each dependency matches what Renovate's extractor emits for that manager. normalize() then applies
// Renovate's normalizeDepNames (workers/repository/extract/manager-files): packageName ??= depName, and
// depName = packageName when depName is missing.
const normalize = (dep) => {
  const out = { ...dep };
  out.packageName ??= out.depName;
  out.depName ??= out.packageName;
  return out;
};
const mise = { manager: 'mise', depName: 'python', packageName: 'python/cpython', datasource: 'github-tags' };
const deps = [
  { id: 'mise', dep: mise, versioning: 'semver-coerced', currentVersion: '3.14.6',
    releases: ['3.13.11', '3.14.6', '3.14.7', '3.14.11', '3.15.0rc1', '3.15.0', '3.15.3'] },
  { id: 'mise-on-3.15', dep: mise, versioning: 'semver-coerced', currentVersion: '3.15.2',
    releases: ['3.14.11', '3.15.2', '3.15.3'] },
  { id: 'pyenv', dep: { manager: 'pyenv', depName: 'python', datasource: 'docker' }, versioning: 'docker',
    currentVersion: '3.13', releases: ['3.13', '3.14', '3.15'] },
  { id: 'dockerfile-minor-tag', versioning: 'docker', currentVersion: '3.14-slim',
    dep: { manager: 'dockerfile', depName: 'python', datasource: 'docker', depType: 'final' },
    releases: ['3.13-slim', '3.14-slim', '3.15-slim'] },
  { id: 'dockerfile-patch-tag', versioning: 'docker', currentVersion: '3.14.2-slim',
    dep: { manager: 'dockerfile', depName: 'python', datasource: 'docker', depType: 'final' },
    releases: ['3.14.2-slim', '3.14.3-slim', '3.14.11-slim', '3.15.0-slim', '3.15.3-slim'] },
  { id: 'setup-python', versioning: 'npm', currentVersion: '3.14.6',
    dep: { manager: 'github-actions', depName: 'python', packageName: 'actions/python-versions',
      datasource: 'github-releases', depType: 'uses-with' },
    releases: ['3.14.6', '3.14.11', '3.15.0', '3.15.3'] },
  { id: 'requires-python', versioning: 'pep440', currentVersion: '3.14.6',
    dep: { manager: 'pep621', packageName: 'python', depType: 'requires-python', datasource: 'python-version' },
    releases: ['3.14.6', '3.14.7', '3.15.0'] },
  // Negative control: a non-python runtime must not pick up the cap.
  { id: 'node-control', versioning: 'semver-coerced', currentVersion: '22.11.0',
    dep: { manager: 'mise', depName: 'node', datasource: 'node-version' },
    releases: ['22.11.0', '22.12.0', '24.11.1'] },
];

const cases = [];
for (const [consumer, build] of Object.entries(consumers)) {
  for (const d of deps) {
    const cfg = await applyPackageRules({ ...build(), ...normalize(d.dep), versioning: d.versioning });
    const api = versioning.get(d.versioning);
    const offered = filterVersions(
      { ...cfg, ignoreUnstable: true, respectLatest: false },
      d.currentVersion,
      null,
      d.releases.map((version) => ({ version })),
      api,
    ).map((r) => r.version);
    cases.push({
      consumer,
      dep: d.id,
      currentVersion: d.currentVersion,
      candidates: d.releases.filter((v) => api.isGreaterThan(v, d.currentVersion)),
      allowedVersions: cfg.allowedVersions ?? null,
      offered,
    });
  }
}

const get = (consumer, dep) => cases.find((c) => c.consumer === consumer && c.dep === dep);
const offered = (consumer, dep) => get(consumer, dep).offered;
// Root consumers: 3.14 patches flow, 3.15 never does, lagging lines can still reach 3.14.
assert.deepEqual(offered('root', 'mise'), ['3.14.7', '3.14.11']);
assert.deepEqual(offered('root', 'mise-on-3.15'), []);
assert.deepEqual(offered('root', 'pyenv'), ['3.14']);
assert.deepEqual(offered('root', 'dockerfile-minor-tag'), []);
assert.deepEqual(offered('root', 'dockerfile-patch-tag'), ['3.14.3-slim', '3.14.11-slim']);
assert.deepEqual(offered('root', 'setup-python'), ['3.14.11']);
assert.deepEqual(offered('root', 'requires-python'), ['3.14.7']);
// The cap must not leak to other dependencies.
for (const consumer of Object.keys(consumers)) {
  assert.equal(get(consumer, 'node-control').allowedVersions, null);
  assert.deepEqual(offered(consumer, 'node-control'), ['22.12.0', '24.11.1']);
}
// Stack caps stay stricter where they apply: mise for ansible; mise, Docker and pep621 for mcp.
assert.equal(get('ansible', 'mise').allowedVersions, '<3.14.0');
assert.deepEqual(offered('ansible', 'mise'), []);
assert.deepEqual(offered('ansible', 'pyenv'), ['3.14']);
assert.equal(get('mcp', 'mise').allowedVersions, '<3.14.0');
assert.equal(get('mcp', 'pyenv').allowedVersions, '<=3.13');
assert.equal(get('mcp', 'dockerfile-patch-tag').allowedVersions, '<=3.13');
assert.equal(get('mcp', 'requires-python').allowedVersions, '<3.14');
assert.deepEqual(offered('mcp', 'pyenv'), []);

const receipt = {
  decision: 'D018',
  renovateVersion,
  generatedBy: 'scripts/replay-d018.mjs',
  inputs: Object.fromEntries(
    [
      'default.json',
      'presets/mise.json',
      'presets/github-actions-security.json',
      'presets/python.json',
      'presets/ansible.json',
      'presets/python-mcp.json',
    ].map((f) => [f, sha256File(f)]),
  ),
  limits:
    'applyPackageRules + filterVersions over fixed release lists, with normalizeDepNames modelled; no extraction, datasource lookup, branch grouping, or dashboard.',
  cases,
};
fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`D018 replay: ${cases.length} cases, all assertions passed. Receipt: ${receiptPath}`);
