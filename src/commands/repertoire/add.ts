/**
 * takt repertoire add — install a repertoire package from GitHub.
 *
 * Usage:
 *   takt repertoire add github:{owner}/{repo}@{ref}
 *   takt repertoire add github:{owner}/{repo}          (uses default branch)
 */

import { mkdirSync, mkdtempSync, copyFileSync, existsSync, lstatSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { stringify as stringifyYaml } from 'yaml';
import {
  getBuiltinProviderOptionsDir,
  getBuiltinLanguageStepsDir,
  getGlobalProviderOptionsDir,
  getGlobalStepsDir,
  getProjectProviderOptionsDir,
  getProjectStepsDir,
  getRepertoireDir,
  getRepertoirePackageDir,
} from '../../infra/config/paths.js';
import { resolveWorkflowConfigValues } from '../../infra/config/resolveWorkflowConfigValue.js';
import { parseGithubSpec } from '../../features/repertoire/github-spec.js';
import {
  parseTaktRepertoireConfig,
  validateTaktRepertoirePath,
  validateMinVersion,
  isVersionCompatible,
  checkPackageHasContentWithContext,
  validateRealpathInsideRoot,
  resolveRepertoireConfigPath,
} from '../../features/repertoire/takt-repertoire-config.js';
import { collectCopyTargets } from '../../features/repertoire/file-filter.js';
import { parseTarVerboseListing } from '../../features/repertoire/tar-parser.js';
import { resolveRef } from '../../features/repertoire/github-ref-resolver.js';
import { atomicReplace, cleanupResiduals } from '../../features/repertoire/atomic-update.js';
import { generateLockFile, extractCommitSha } from '../../features/repertoire/lock-file.js';
import { TAKT_REPERTOIRE_MANIFEST_FILENAME, TAKT_REPERTOIRE_LOCK_FILENAME } from '../../features/repertoire/constants.js';
import {
  PACKAGE_PROVIDER_OPTIONS_DIR,
  summarizeFacetsByType,
  detectEditWorkflows,
  formatEditWorkflowWarnings,
} from '../../features/repertoire/pack-summary.js';
import { getScopedProviderOptionsCandidateKey } from '../../infra/config/loaders/providerOptionsLookupDirectories.js';
import { getScopedStepFragmentCandidateKey } from '../../infra/config/loaders/stepFragmentLookupDirectories.js';
import { FACET_POOL_EXTENSIONS } from '../../infra/config/loaders/facetPoolLookupDirectories.js';
import { assertCopiedStepFragmentReferences, assertCopiedFacetPoolReferences } from '../../features/repertoire/step-fragment-integrity.js';
import { confirm } from '../../shared/prompt/index.js';
import { info, success } from '../../shared/ui/index.js';
import { sanitizeTerminalText } from '../../shared/utils/text.js';
import { realpathNative } from '../../shared/utils/pathBoundary.js';
import { createLogger, ensureCurrentTmpDirExists, getErrorMessage } from '../../shared/utils/index.js';

const require = createRequire(import.meta.url);
const { version: TAKT_VERSION } = require('../../../package.json') as { version: string };

const GH_API_MAX_BUFFER_BYTES = 100 * 1024 * 1024;

const log = createLogger('repertoire-add');

function readRequiredPackageSource(absolutePath: string, relativePath: string): string {
  try {
    return readFileSync(absolutePath, 'utf-8');
  } catch (error) {
    throw new Error(`Failed to read required package source: ${relativePath}`, { cause: error });
  }
}

export async function repertoireAddCommand(spec: string): Promise<void> {
  const { owner, repo, ref: specRef } = parseGithubSpec(spec);

  try {
    execFileSync('gh', ['--version'], {
      stdio: 'pipe',
      maxBuffer: GH_API_MAX_BUFFER_BYTES,
    });
  } catch {
    throw new Error(
      '`gh` CLI がインストールされていません。https://cli.github.com からインストールしてください',
    );
  }

  const execGh = (args: string[]) => execFileSync('gh', args, {
    encoding: 'utf-8',
    stdio: 'pipe',
    maxBuffer: GH_API_MAX_BUFFER_BYTES,
  });

  const execGhBinary = (args: string[]) => execFileSync('gh', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GH_API_MAX_BUFFER_BYTES,
  });

  const ref = resolveRef(specRef, owner, repo, execGh);
  const displayOwner = sanitizeTerminalText(owner);
  const displayRepo = sanitizeTerminalText(repo);
  const displayRef = sanitizeTerminalText(ref);

  const tmpBase = mkdtempSync(join(ensureCurrentTmpDirExists(), 'takt-import-'));
  const tmpTarPath = join(tmpBase, 'archive.tar.gz');
  const tmpExtractDir = join(tmpBase, 'extract');
  const tmpIncludeFile = join(tmpBase, 'include.txt');

  try {
    mkdirSync(tmpExtractDir, { recursive: true });

    info(`📦 ${displayOwner}/${displayRepo} @${displayRef} をダウンロード中...`);
    const tarballBuffer = execGhBinary([
      'api',
      `/repos/${owner}/${repo}/tarball/${ref}`,
    ]);
    writeFileSync(tmpTarPath, tarballBuffer);

    const tarVerboseList = execFileSync('tar', ['tvzf', tmpTarPath], {
      encoding: 'utf-8',
      stdio: 'pipe',
    });

    const verboseLines = tarVerboseList.split('\n').filter(l => l.trim());
    const { firstDirEntry, includePaths } = parseTarVerboseListing(verboseLines);

    const commitSha = extractCommitSha(firstDirEntry);

    if (includePaths.length > 0) {
      writeFileSync(tmpIncludeFile, includePaths.join('\n') + '\n');
      execFileSync(
        'tar',
        ['xzf', tmpTarPath, '-C', tmpExtractDir, '--strip-components=1', '-T', tmpIncludeFile],
        { stdio: 'pipe' },
      );
    }

    const packConfigPath = resolveRepertoireConfigPath(tmpExtractDir);

    const packConfigYaml = readFileSync(packConfigPath, 'utf-8');
    const config = parseTaktRepertoireConfig(packConfigYaml);
    validateTaktRepertoirePath(config.path);

    if (config.takt?.min_version) {
      validateMinVersion(config.takt.min_version);
      if (!isVersionCompatible(config.takt.min_version, TAKT_VERSION)) {
        throw new Error(
          `このパッケージは TAKT ${config.takt.min_version} 以降が必要です（現在: ${TAKT_VERSION}）`,
        );
      }
    }

    const packageRoot = config.path === '.' ? tmpExtractDir : join(tmpExtractDir, config.path);

    validateRealpathInsideRoot(packageRoot, tmpExtractDir);

    checkPackageHasContentWithContext(packageRoot, {
      manifestPath: packConfigPath,
      configuredPath: config.path,
    });

    const targets = collectCopyTargets(packageRoot);
    const facetFiles = targets.filter(t => t.relativePath.startsWith('facets/'));
    const workflowFiles = targets.filter(t => t.relativePath.startsWith('workflows/'));
    const providerOptionsFiles = targets.filter(t => t.relativePath.startsWith('provider-options/'));
    const stepFiles = targets.filter(t => t.relativePath.startsWith('steps/'));
    const copiedStepNames = new Set(stepFiles.map((target) => target.relativePath.replace(/^steps\//, '').replace(/\.ya?ml$/, '')));

    const facetSummary = summarizeFacetsByType(facetFiles.map(t => t.relativePath));

    const workflowYamls: Array<{ name: string; content: string; relativePath: string }> = [];
    for (const workflowFile of workflowFiles) {
      const content = readRequiredPackageSource(workflowFile.absolutePath, workflowFile.relativePath);
      workflowYamls.push({
        name: workflowFile.relativePath.replace(/^workflows\//, ''),
        content,
        relativePath: workflowFile.relativePath,
      });
    }
    const stepSources = [];
    for (const stepFile of stepFiles) {
      const content = readRequiredPackageSource(stepFile.absolutePath, stepFile.relativePath);
      stepSources.push({ content, path: stepFile.relativePath });
    }
    const integritySources = [
      ...workflowYamls.map(({ content, relativePath }) => ({ content, path: relativePath })),
      ...stepSources,
    ];
    assertCopiedStepFragmentReferences({
      sources: integritySources,
      packageRoot,
      copiedStepNames,
      owner,
      repo,
    });
    const facetPoolFiles = targets.filter(({ relativePath }) => /^facet-pools\/[^/]+\.ya?ml$/.test(relativePath));
    const copiedPoolNames = new Set(facetPoolFiles.map((target) => target.relativePath.replace(/^facet-pools\//, '').replace(/\.ya?ml$/, '')));
    const copiedPoolFilesByPath = new Map(facetPoolFiles.map((target) => [realpathNative(target.absolutePath), target]));
    const selectedPoolFiles = new Set([...copiedPoolNames].map((name) => {
      const sourcePath = FACET_POOL_EXTENSIONS
        .map((extension) => `facet-pools/${name}${extension}`)
        .find((path) => existsSync(join(packageRoot, path)));
      const absolutePath = sourcePath === undefined ? undefined : join(packageRoot, sourcePath);
      const target = absolutePath !== undefined && lstatSync(absolutePath, { throwIfNoEntry: false })?.isFile()
        ? copiedPoolFilesByPath.get(realpathNative(absolutePath))
        : undefined;
      if (target === undefined) {
        throw new Error(`Facet pool "${sanitizeTerminalText(sourcePath ?? name)}" is excluded from package installation`);
      }
      return target;
    }));
    const externalPools = [...selectedPoolFiles].map((target) => ({
      content: readRequiredPackageSource(target.absolutePath, target.relativePath),
      path: target.relativePath,
    }));
    const copiedFacetNamesByType = new Map<string, Set<string>>();
    for (const facetFile of facetFiles) {
      const parts = facetFile.relativePath.split('/');
      if (parts.length >= 3 && parts[1] !== undefined && parts[2] !== undefined) {
        const facetType = parts[1];
        const facetName = parts[2].replace(/\.md$/, '');
        let set = copiedFacetNamesByType.get(facetType);
        if (set === undefined) {
          set = new Set();
          copiedFacetNamesByType.set(facetType, set);
        }
        set.add(facetName);
      }
    }
    assertCopiedFacetPoolReferences({
      sources: integritySources,
      externalPools,
      packageRoot,
      selectedPoolRealPaths: new Set([...selectedPoolFiles].map(({ absolutePath }) => realpathNative(absolutePath))),
      copiedFacetNamesByType,
      copiedFacetPaths: targets.filter(({ relativePath }) => relativePath.endsWith('.md')).map(({ absolutePath }) => absolutePath),
      owner,
      repo,
    });
    const providerOptionsYamls: Array<{ name: string; content: string; relativePath: string }> = [];
    const workflowRelativeProviderOptionsFiles = workflowFiles.filter(t => t.relativePath.includes('/provider-options/'));
    for (const providerOptionsFile of [...providerOptionsFiles, ...workflowRelativeProviderOptionsFiles]) {
      try {
        const content = readFileSync(providerOptionsFile.absolutePath, 'utf-8');
        providerOptionsYamls.push({
          name: providerOptionsFile.relativePath.replace(/^provider-options\//, ''),
          content,
          relativePath: providerOptionsFile.relativePath,
        });
      } catch (err) {
        log.debug('Failed to parse provider-options YAML for edit check', { path: providerOptionsFile.absolutePath, error: getErrorMessage(err) });
      }
    }
    const projectCwd = process.cwd();
    const { language } = resolveWorkflowConfigValues(projectCwd, ['language']);
    const repertoireDir = getRepertoireDir();
    const packageWorkflowDir = join(getRepertoirePackageDir(owner, repo), 'workflows');
    const editWorkflows = detectEditWorkflows(workflowYamls, providerOptionsYamls, {
      providerOptionsCandidateDirs: [
        getProjectProviderOptionsDir(projectCwd),
        getGlobalProviderOptionsDir(),
        getBuiltinProviderOptionsDir(language),
      ],
      providerOptionsScopedCandidateDirs: new Map([
        [getScopedProviderOptionsCandidateKey(owner, repo), [PACKAGE_PROVIDER_OPTIONS_DIR]],
      ]),
      stepFragmentCandidateDirs: [
        join(packageRoot, 'steps'),
        getProjectStepsDir(projectCwd),
        getGlobalStepsDir(),
        getBuiltinLanguageStepsDir(language),
      ],
      stepFragmentScopedCandidateDirs: new Map([
        [getScopedStepFragmentCandidateKey(owner, repo), [join(packageRoot, 'steps')]],
      ]),
      context: {
        projectDir: projectCwd,
        lang: language,
        workflowDir: packageWorkflowDir,
        repertoireDir,
      },
    });

    info(`\n📦 ${displayOwner}/${displayRepo} @${displayRef}`);
    info(`   facets:  ${sanitizeTerminalText(facetSummary)}`);
    if (workflowFiles.length > 0) {
      const workflowNames = workflowFiles.map(t =>
        t.relativePath.replace(/^workflows\//, '').replace(/\.yaml$/, ''),
      );
      info(`   workflows:  ${workflowFiles.length} (${workflowNames.map(sanitizeTerminalText).join(', ')})`);
    } else {
      info('   workflows:  0');
    }
    if (stepFiles.length > 0) {
      const stepNames = stepFiles.map(t =>
        t.relativePath.replace(/^steps\//, '').replace(/\.ya?ml$/, ''),
      );
      info(`   steps:  ${stepFiles.length} (${stepNames.map(sanitizeTerminalText).join(', ')})`);
    } else {
      info('   steps:  0');
    }
    for (const workflow of editWorkflows) {
      for (const warning of formatEditWorkflowWarnings(workflow)) {
        info(warning);
      }
    }
    info('');

    const confirmed = await confirm('インストールしますか？', false);
    if (!confirmed) {
      info('キャンセルしました');
      return;
    }

    const packageDir = getRepertoirePackageDir(owner, repo);

    if (existsSync(packageDir)) {
      info(`⚠ パッケージ @${displayOwner}/${displayRepo} は既にインストールされています`);
      const overwrite = await confirm(
        '上書きしますか？',
        false,
      );
      if (!overwrite) {
        info('キャンセルしました');
        return;
      }
    }

    cleanupResiduals(packageDir);

    await atomicReplace({
      packageDir,
      install: async () => {
        for (const target of targets) {
          const destFile = join(packageDir, target.relativePath);
          mkdirSync(dirname(destFile), { recursive: true });
          copyFileSync(target.absolutePath, destFile);
        }
        copyFileSync(packConfigPath, join(packageDir, TAKT_REPERTOIRE_MANIFEST_FILENAME));

        const lock = generateLockFile({
          source: `github:${owner}/${repo}`,
          ref,
          commitSha,
          importedAt: new Date(),
        });
        writeFileSync(join(packageDir, TAKT_REPERTOIRE_LOCK_FILENAME), stringifyYaml(lock));
      },
    });

    success(`✅ ${displayOwner}/${displayRepo} @${displayRef} をインストールしました`);
  } finally {
    if (existsSync(tmpBase)) rmSync(tmpBase, { recursive: true, force: true });
  }
}
