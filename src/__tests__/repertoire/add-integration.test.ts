import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const {
  mockExecFileSync,
  mockConfirm,
  mockInfo,
  mockResolveRef,
  mockPaths,
  mockFsFailure,
} = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
  mockConfirm: vi.fn(),
  mockInfo: vi.fn(),
  mockResolveRef: vi.fn(),
  mockPaths: {
    root: '',
  },
  mockFsFailure: {
    lstatPathSuffix: '',
    readFilePathSuffix: '',
    readdirPathSuffix: '',
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      if (mockFsFailure.lstatPathSuffix !== '' && String(args[0]).endsWith(mockFsFailure.lstatPathSuffix)) {
        throw new Error('permission denied');
      }
      return actual.lstatSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (mockFsFailure.readFilePathSuffix !== '' && String(args[0]).endsWith(mockFsFailure.readFilePathSuffix)) {
        throw new Error('permission denied');
      }
      return actual.openSync(...args);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (mockFsFailure.readFilePathSuffix !== '' && String(args[0]).endsWith(mockFsFailure.readFilePathSuffix)) {
        throw new Error('permission denied');
      }
      return actual.readFileSync(...args);
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (mockFsFailure.readdirPathSuffix !== '' && String(args[0]).endsWith(mockFsFailure.readdirPathSuffix)) {
        throw new Error('permission denied');
      }
      return actual.readdirSync(...args);
    },
  };
});

vi.mock('node:child_process', () => ({
  execFileSync: mockExecFileSync,
}));

vi.mock('../../features/repertoire/github-ref-resolver.js', () => ({
  resolveRef: mockResolveRef,
}));

vi.mock('../../infra/config/paths.js', () => ({
  getBuiltinProviderOptionsDir: (lang: string) => `${mockPaths.root}/builtins/${lang}/provider-options`,
  getBuiltinLanguageStepsDir: (lang: string) => `${mockPaths.root}/builtins/${lang}/steps`,
  getGlobalProviderOptionsDir: () => `${mockPaths.root}/home/.takt/provider-options`,
  getGlobalStepsDir: () => `${mockPaths.root}/home/.takt/steps`,
  getProjectProviderOptionsDir: (projectDir: string) => `${projectDir}/.takt/provider-options`,
  getProjectStepsDir: (projectDir: string) => `${projectDir}/.takt/steps`,
  getRepertoireDir: () => `${mockPaths.root}/home/.takt/repertoire`,
  getRepertoirePackageDir: (owner: string, repo: string) => `${mockPaths.root}/home/.takt/repertoire/@${owner}/${repo}`,
}));

vi.mock('../../infra/config/resolveWorkflowConfigValue.js', () => ({
  resolveWorkflowConfigValues: vi.fn(() => ({ language: 'ja' })),
}));

vi.mock('../../shared/prompt/index.js', () => ({
  confirm: mockConfirm,
}));

vi.mock('../../shared/ui/index.js', () => ({
  info: mockInfo,
  success: vi.fn(),
}));

vi.mock('../../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import { repertoireAddCommand } from '../../commands/repertoire/add.js';
import { captureError } from '../helpers/repertoire-test-helpers.js';
import { MAX_FILE_SIZE } from '../../features/repertoire/file-filter.js';

let workflowCapabilitySet = 'edit';
let workflowUsesExcludedFragment = false;
let stepFragmentFileName = '';
let externalPoolFixtures: Record<string, string> | undefined;
let externalPoolSymlink: string | undefined;

describe('repertoireAddCommand install summary integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPaths.root = '';
    workflowCapabilitySet = 'edit';
    workflowUsesExcludedFragment = false;
    stepFragmentFileName = '';
    externalPoolFixtures = undefined;
    externalPoolSymlink = undefined;
    mockFsFailure.lstatPathSuffix = '';
    mockFsFailure.readFilePathSuffix = '';
    mockFsFailure.readdirPathSuffix = '';
    mockConfirm.mockResolvedValue(false);
    mockResolveRef.mockReturnValue('main');
  });

  afterEach(() => {
    if (mockPaths.root !== '') {
      rmSync(mockPaths.root, { recursive: true, force: true });
    }
  });

  it('should report capability tools discovered through real package collection and summary detection', async () => {
    mockPaths.root = mkdirTempRoot();
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    const messages = mockInfo.mock.calls.map((call) => String(call[0]));
    expect(messages).toContainEqual(expect.stringContaining('workflow.yaml: capabilities.allowed_tools: [Bash]'));
  });

  it('should report capability tools from self scoped package refs before installation', async () => {
    mockPaths.root = mkdirTempRoot();
    workflowCapabilitySet = '@owner/repo/edit';
    writeInstalledProviderOptions('claude:\n  allowed_tools: [Read]\n');
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    const messages = mockInfo.mock.calls.map((call) => String(call[0]));
    expect(messages).toContainEqual(expect.stringContaining('workflow.yaml: capabilities.allowed_tools: [Bash]'));
    expect(messages).not.toContainEqual(expect.stringContaining('workflow.yaml: capabilities.allowed_tools: [Read]'));
  });

  it('should reject before confirmation when the real collector excludes a referenced step fragment', async () => {
    mockPaths.root = mkdirTempRoot();
    workflowUsesExcludedFragment = true;
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow('Step fragment "excluded" referenced by workflows/workflow.yaml is excluded from package installation');

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('rejects installation when the collector excludes a bare facet required by an external pool', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({ 'facets/policies/review.md': oversizedFacet() });
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facets\/policies\/review\.md.*facet-pools\/reviewers\.yaml/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('rejects installation when the collector excludes an external pool facet parent', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({
      'facets/policies/review.md': '{extends:parent}\n# Review\n',
      'facets/policies/parent.md': oversizedFacet(),
    });
    mockFsFailure.readFilePathSuffix = '/extract/facets/policies/parent.md';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facets\/policies\/parent\.md.*facet-pools\/reviewers\.yaml/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('rejects an excluded preferred nested partial even when a lower-priority copy is available', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({
      'facets/policies/review.md': '{{include:policies/first}}\n',
      'facets/partials/policies/first.md': '{{ include : policies/final }}\n',
      'facets/partials/policies/final.md': oversizedFacet(),
      'facet-pools/facets/partials/policies/final.md': '# Lower-priority final\n',
    });
    mockFsFailure.readFilePathSuffix = '/extract/facets/partials/policies/final.md';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facets\/partials\/policies\/final\.md.*facet-pools\/reviewers\.yaml/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('offers installation when the selected nested partial is included and a lower-priority copy is excluded', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({
      'facets/policies/review.md': '{{include:policies/first}}\n',
      'facets/partials/policies/first.md': '{{include:policies/final}}\n',
      'facets/partials/policies/final.md': '# Preferred final\n',
      'facet-pools/facets/partials/policies/final.md': oversizedFacet(),
    });
    mockFsFailure.readFilePathSuffix = '/extract/facet-pools/facets/partials/policies/final.md';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    expect(mockConfirm).toHaveBeenCalledOnce();
  });

  it('ignores dependencies of a .yml pool shadowed by its .yaml counterpart', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({
      'facets/policies/review.md': '# Preferred review\n',
      'facet-pools/reviewers.yml': poolDefinition('fallback'),
      'facets/policies/fallback.md': oversizedFacet(),
    });
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    expect(mockConfirm).toHaveBeenCalledOnce();
  });

  it('matches the copied file selected through case-insensitive pool lookup', async (context) => {
    mockPaths.root = mkdirTempRoot();
    writeFileSync(join(mockPaths.root, 'CaseProbe'), '');
    if (!existsSync(join(mockPaths.root, 'caseprobe'))) context.skip('Requires a case-insensitive filesystem');
    externalPoolFixtures = {
      'facet-pools/Reviewers.yaml': poolDefinition('review'),
      'facets/policies/review.md': '# Preferred review\n',
      'facet-pools/reviewers.yml': poolDefinition('fallback'),
      'facets/policies/fallback.md': oversizedFacet(),
    };
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    expect(mockConfirm).toHaveBeenCalledOnce();
  });

  it('matches the selected pool when the workflow uses another case and only one definition exists', async (context) => {
    mockPaths.root = mkdirTempRoot();
    writeFileSync(join(mockPaths.root, 'CaseProbe'), '');
    if (!existsSync(join(mockPaths.root, 'caseprobe'))) context.skip('Requires a case-insensitive filesystem');
    externalPoolFixtures = {
      'facet-pools/Reviewers.yaml': poolDefinition('review'),
      'facets/policies/review.md': '# Review\n',
    };
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    expect(mockConfirm).toHaveBeenCalledOnce();
  });

  it.for([
    { kind: 'extends', review: '{extends:base}\n# Review\n', path: 'facets/policies/Base.md' },
    { kind: 'include', review: '{{include:policies/base}}\n', path: 'facets/partials/policies/Base.md' },
  ])('matches a copied $kind dependency reached through case-insensitive lookup', async ({ review, path }, context) => {
    mockPaths.root = mkdirTempRoot();
    writeFileSync(join(mockPaths.root, 'CaseProbe'), '');
    if (!existsSync(join(mockPaths.root, 'caseprobe'))) context.skip('Requires a case-insensitive filesystem');
    externalPoolFixtures = externalPoolFiles({
      'facets/policies/review.md': review,
      [path]: '# Base\n',
    });
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await repertoireAddCommand('github:owner/repo@main');

    expect(mockConfirm).toHaveBeenCalledOnce();
  });

  it('rejects a preferred pool symlink even when its target is copied', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = {
      'facet-pools/other.yaml': poolDefinition('review'),
      'facet-pools/reviewers.yml': poolDefinition('review'),
      'facets/policies/review.md': '# Review\n',
    };
    externalPoolSymlink = 'other.yaml';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facet-pools\/reviewers\.yaml.*excluded from package installation/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('rejects installation when excluding .yaml would expose a shadowed .yml pool', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = externalPoolFiles({
      'facet-pools/reviewers.yaml': oversizedFacet(),
      'facet-pools/reviewers.yml': poolDefinition('fallback'),
      'facets/policies/fallback.md': '# Fallback review\n',
    });
    mockFsFailure.readFilePathSuffix = '/extract/facet-pools/reviewers.yaml';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facet-pools\/reviewers\.yaml.*excluded from package installation/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('checks dependencies of the .yml pool when there is no .yaml counterpart', async () => {
    mockPaths.root = mkdirTempRoot();
    externalPoolFixtures = {
      'facet-pools/reviewers.yml': poolDefinition('fallback'),
      'facets/policies/fallback.md': oversizedFacet(),
    };
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/facets\/policies\/fallback\.md.*facet-pools\/reviewers\.yml/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('should not confirm or install when package collection cannot read a discovered step fragment directory', async () => {
    mockPaths.root = mkdirTempRoot();
    mockFsFailure.readdirPathSuffix = '/extract/steps';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/Failed to read package directory: .*\/extract\/steps/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('should not confirm or install when package collection cannot inspect an enumerated step fragment', async () => {
    mockPaths.root = mkdirTempRoot();
    stepFragmentFileName = 'review.yaml';
    mockFsFailure.lstatPathSuffix = '/extract/steps/review.yaml';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    await expect(repertoireAddCommand('github:owner/repo@main'))
      .rejects.toThrow(/Failed to inspect package entry: .*\/extract\/steps\/review\.yaml/);

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('should include the step fragment path and preserve its cause when reading a collected fragment fails', async () => {
    mockPaths.root = mkdirTempRoot();
    stepFragmentFileName = 'review.yaml';
    mockFsFailure.readFilePathSuffix = '/extract/steps/review.yaml';
    mockExecFileSync.mockImplementation(createPackageCommandHandler);

    const error = await captureError(() => repertoireAddCommand('github:owner/repo@main'));

    expect(error.message).toContain('steps/review.yaml');
    expect(error.cause).toBeInstanceOf(Error);
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});

function createPackageCommandHandler(cmd: string, args: string[], options?: { encoding?: string }): Buffer | string {
  if (cmd === 'gh' && args[0] === '--version') {
    return Buffer.from('gh version 2.0.0');
  }
  if (cmd === 'gh' && args[0] === 'api') {
    return Buffer.from('tarball');
  }
  if (cmd === 'tar' && args[0] === 'tvzf') {
    return tarListing();
  }
  if (cmd === 'tar' && args[0] === 'xzf') {
    extractPackage(args);
    return options?.encoding === 'utf-8' ? '' : Buffer.from('');
  }
  throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
}

function mkdirTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'takt-repertoire-add-integration-'));
}

function oversizedFacet(): string {
  return 'x'.repeat(MAX_FILE_SIZE + 1);
}

function poolDefinition(policy: string): string {
  return `candidates:
  - id: review
    description: Review changes
    policy: ${policy}
`;
}

function externalPoolFiles(files: Record<string, string>): Record<string, string> {
  return { 'facet-pools/reviewers.yaml': poolDefinition('review'), ...files };
}

function tarListing(): string {
  return [
    'drwxr-xr-x  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/',
    '-rw-r--r--  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/takt-repertoire.yaml',
    '-rw-r--r--  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/workflows/workflow.yaml',
    '-rw-r--r--  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/provider-options/edit.yaml',
    ...(workflowUsesExcludedFragment
      ? ['lrwxr-xr-x  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/steps/excluded.yaml -> ../workflows/workflow.yaml']
      : []),
    ...(stepFragmentFileName === ''
      ? []
      : [`-rw-r--r--  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/steps/${stepFragmentFileName}`]),
    ...(externalPoolFixtures !== undefined ? [
      ...Object.entries(externalPoolFixtures).map(([path, content]) => (
        `-rw-r--r--  0 owner/repo ${Buffer.byteLength(content)} 2026-06-01 12:00 owner-repo-main/${path}`
      )),
    ] : []),
    ...(externalPoolSymlink === undefined ? [] : [
      `lrwxr-xr-x  0 owner/repo 0 2026-06-01 12:00 owner-repo-main/facet-pools/reviewers.yaml -> ${externalPoolSymlink}`,
    ]),
  ].join('\n');
}

function extractPackage(args: string[]): void {
  const targetDir = args[args.indexOf('-C') + 1];
  if (targetDir === undefined) {
    throw new Error('tar extract target directory was not provided');
  }
  mkdirSync(join(targetDir, 'workflows'), { recursive: true });
  mkdirSync(join(targetDir, 'provider-options'), { recursive: true });
  mkdirSync(join(targetDir, 'steps'), { recursive: true });
  writeFileSync(join(targetDir, 'takt-repertoire.yaml'), 'path: .\n');
  let workflowYaml = workflowUsesExcludedFragment
    ? 'steps:\n  - uses: excluded\n'
    : [
        'steps:',
        '  - name: run',
        `    capabilities: "${workflowCapabilitySet}"`,
        '',
      ].join('\n');
  if (externalPoolFixtures !== undefined) {
    for (const [path, content] of Object.entries(externalPoolFixtures)) {
      const absolutePath = join(targetDir, path);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, content);
    }
    if (externalPoolSymlink !== undefined) {
      symlinkSync(externalPoolSymlink, join(targetDir, 'facet-pools', 'reviewers.yaml'));
    }
    workflowYaml += 'facet_pools:\n  reviewers:\n    uses: reviewers\n';
  }
  writeFileSync(join(targetDir, 'workflows', 'workflow.yaml'), workflowYaml);
  writeFileSync(join(targetDir, 'provider-options', 'edit.yaml'), 'claude:\n  allowed_tools: [Bash]\n');
  if (stepFragmentFileName !== '') {
    writeFileSync(join(targetDir, 'steps', stepFragmentFileName), 'persona: reviewer\n');
  }
  if (workflowUsesExcludedFragment) {
    symlinkSync(join(targetDir, 'workflows', 'workflow.yaml'), join(targetDir, 'steps', 'excluded.yaml'));
  }
}

function writeInstalledProviderOptions(content: string): void {
  const providerOptionsDir = join(mockPaths.root, 'home', '.takt', 'repertoire', '@owner', 'repo', 'provider-options');
  mkdirSync(providerOptionsDir, { recursive: true });
  writeFileSync(join(providerOptionsDir, 'edit.yaml'), content);
}
