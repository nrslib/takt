import { describe, expect, it } from 'vitest';
import {
  mergeProviderOptions,
  normalizeProviderOptions,
  resolveEffectiveProviderOptions,
  resolveEffectiveTeamLeaderPartProviderOptions,
  resolveProviderOptionOrigin,
  resolveProviderOptionSource,
  resolveProviderOptionsSources,
  selectEnvironmentProviderOptions,
} from '../infra/config/providerOptions.js';
import {
  buildRawTaktProvidersOrThrow,
  denormalizeProviderOptions,
} from '../infra/config/configNormalizers.js';
import {
  PROVIDER_OPTIONS_ENV_SPECS,
  PROVIDER_OPTIONS_TRACE_PATHS,
  PROVIDER_OPTIONS_TRACKED_KEYS,
  PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS,
  getPresentProviderOptionPaths,
  toProviderOptionsTracePath,
} from '../infra/config/providerOptionsContract.js';
import { resolvePromotionProviderOptions } from '../core/workflow/promotion/promotion-runtime.js';
import type { StepProviderOptions } from '../core/models/workflow-provider-options.js';

function asProviderOptions(value: unknown): StepProviderOptions {
  return value as StepProviderOptions;
}

describe('resolveEffectiveProviderOptions', () => {
  it('Skill leaves do not inherit a sibling provider origin', () => {
    const resolver = (path: string) => (
      path === 'codex' || path === 'claude' ? 'env' : 'default'
    );

    expect(resolveProviderOptionOrigin(resolver, 'codex.skills.repo', 'project')).toBe('default');
    expect(resolveProviderOptionOrigin(resolver, 'codex.skills.user', 'project')).toBe('default');
    expect(resolveProviderOptionOrigin(resolver, 'claude.skills.enabled', 'project')).toBe('default');
  });

  it('env origin keeps config value only for overridden leaf', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'codex.networkAccess' ? 'env' : 'local'),
      {
        codex: { networkAccess: true },
        claude: { allowedTools: ['Read', 'Glob'] },
      },
      {
        codex: { networkAccess: false },
        claude: { allowedTools: ['Read', 'Edit'] },
      },
    );

    expect(result).toEqual({
      codex: { networkAccess: true },
      claude: { allowedTools: ['Read', 'Edit'] },
    });
  });

  it('preserves all supported DeepSeek options through effective resolution', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({
        deepseekHarness: {
          baseUrl: 'https://config.example.test',
          maxTokens: 1024,
          requestTimeoutMs: 1000,
          shutdownTimeoutMs: 2000,
        },
      }),
      asProviderOptions({
        deepseekHarness: {
          baseUrl: 'https://step.example.test',
          maxTokens: 2048,
          requestTimeoutMs: 3000,
          shutdownTimeoutMs: 4000,
        },
      }),
    )).toEqual({
      deepseekHarness: {
        baseUrl: 'https://step.example.test',
        maxTokens: 2048,
        requestTimeoutMs: 3000,
        shutdownTimeoutMs: 4000,
      },
    });
  });

  it('resolves Pi thinkingLevel by existing step/persona/config precedence without losing resource options', () => {
    const configOptions = asProviderOptions({
      pi: { thinkingLevel: 'medium', noSkills: true },
    });
    const personaOptions = asProviderOptions({
      pi: { thinkingLevel: 'high' },
    });
    const stepOptions = asProviderOptions({
      pi: { thinkingLevel: 'low', extensions: ['npm:step-extension'] },
    });

    expect(mergeProviderOptions(configOptions, personaOptions, stepOptions)).toEqual({
      pi: {
        thinkingLevel: 'low',
        extensions: ['npm:step-extension'],
        noSkills: true,
      },
    });
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      configOptions,
      stepOptions,
      personaOptions,
    )).toEqual({
      pi: {
        thinkingLevel: 'low',
        extensions: ['npm:step-extension'],
        noSkills: true,
      },
    });
    expect(resolveProviderOptionSource(
      'pi.thinkingLevel',
      stepOptions,
      [{ source: 'persona_providers', options: personaOptions }],
      configOptions,
      undefined,
      'project',
    )).toBe('step');

    const envResolved = resolveEffectiveProviderOptions(
      'project',
      (path) => (path === 'pi.thinkingLevel' ? 'env' : 'local'),
      asProviderOptions({ pi: { thinkingLevel: 'high' } }),
      asProviderOptions({ pi: { thinkingLevel: 'low' } }),
    );
    expect(envResolved).toEqual({ pi: { thinkingLevel: 'high' } });
    expect(resolveProviderOptionSource(
      'pi.thinkingLevel',
      { pi: { thinkingLevel: 'low' } },
      [],
      { pi: { thinkingLevel: 'high' } },
      (path) => (path === 'pi.thinkingLevel' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  it('preserves a mode-only Pi system prompt option through effective resolution', () => {
    const configOptions = asProviderOptions({ pi: { systemPromptMode: 'replace' } });

    expect(mergeProviderOptions(configOptions)).toEqual({ pi: { systemPromptMode: 'replace' } });
    expect(resolveEffectiveProviderOptions('project', undefined, configOptions, undefined)).toEqual({
      pi: { systemPromptMode: 'replace' },
    });
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({}),
      undefined,
      asProviderOptions({ pi: { systemPromptMode: 'replace' } }),
    )).toEqual({ pi: { systemPromptMode: 'replace' } });
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({}),
      asProviderOptions({ pi: { systemPromptMode: 'append' } }),
    )).toEqual({ pi: { systemPromptMode: 'append' } });
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({ pi: { systemPromptMode: 'append' } }),
      asProviderOptions({ pi: { systemPromptMode: 'replace' } }),
      asProviderOptions({ pi: { systemPromptMode: 'append' } }),
    )).toEqual({ pi: { systemPromptMode: 'replace' } });
    expect(resolveEffectiveProviderOptions(
      'project',
      (path) => (path === 'pi.systemPromptMode' ? 'env' : 'local'),
      asProviderOptions({ pi: { systemPromptMode: 'replace' } }),
      asProviderOptions({ pi: { systemPromptMode: 'append' } }),
    )).toEqual({ pi: { systemPromptMode: 'replace' } });
  });

  it('selects only environment Pi system prompt options for the allowed roots', () => {
    const providerOptions = asProviderOptions({
      pi: { systemPromptMode: 'replace', thinkingLevel: 'high' },
      codex: { fastMode: true },
    });
    const originResolver = (path: string) => (path === 'pi.systemPromptMode' ? 'env' : 'local');

    expect(selectEnvironmentProviderOptions(providerOptions, originResolver, ['pi'])).toEqual({
      pi: { systemPromptMode: 'replace' },
    });
    expect(selectEnvironmentProviderOptions(providerOptions, originResolver, ['codex'])).toBeUndefined();
    expect(selectEnvironmentProviderOptions(providerOptions, () => 'local', ['pi'])).toBeUndefined();
  });

  // `kiro.trustWorkspace` は deny-wins パス — env/CLI に加えてグローバル設定
  // ファイルの `true` も runtime 環境へ引き継ぐ（ドキュメント化された付与契約）。
  // プロジェクト由来の値は引き続き除外する。
  it.each(['env', 'cli', 'global'] as const)(
    'selects kiro.trustWorkspace for runtime environments from a %s origin',
    (origin) => {
      const providerOptions = asProviderOptions({ kiro: { trustWorkspace: true } });
      expect(selectEnvironmentProviderOptions(providerOptions, () => origin, ['kiro']))
        .toEqual({ kiro: { trustWorkspace: true } });
    },
  );

  it('excludes a project-origin kiro.trustWorkspace from runtime environments', () => {
    const providerOptions = asProviderOptions({ kiro: { trustWorkspace: true } });
    expect(selectEnvironmentProviderOptions(providerOptions, () => 'local', ['kiro']))
      .toBeUndefined();
  });

  it('preserves Pi systemPromptMode in a team-leader part while removing Claude allowed tools', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        pi: { systemPromptMode: 'append', thinkingLevel: 'medium' },
        claude: { allowedTools: ['Read', 'Glob'] },
      },
      {
        pi: { systemPromptMode: 'replace', thinkingLevel: 'high' },
        claude: { allowedTools: ['Read', 'Edit'] },
      },
      'pi',
      ['Read', 'Edit'],
    );

    expect(result?.pi?.systemPromptMode).toBe('replace');
    expect(result?.pi?.thinkingLevel).toBe('high');
    expect(result?.claude?.allowedTools).toBeUndefined();
  });

  it.each([true, false])('preserves Codex fastMode=%s when a later layer overrides it', (fastMode) => {
    expect(mergeProviderOptions(
      asProviderOptions({ codex: { fastMode: true } }),
      asProviderOptions({ codex: { fastMode } }),
    )).toEqual({ codex: { fastMode } });
  });

  it('does not create a Codex fastMode value when it is omitted', () => {
    expect(mergeProviderOptions(asProviderOptions({ codex: { networkAccess: true } })))
      .toEqual({ codex: { networkAccess: true } });
  });

  it.each([true, false])('resolves Codex fastMode=%s from the step before persona and config', (fastMode) => {
    const configOptions = asProviderOptions({ codex: { fastMode: !fastMode } });
    const personaOptions = asProviderOptions({ codex: { fastMode: !fastMode } });
    const stepOptions = asProviderOptions({ codex: { fastMode } });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      configOptions,
      stepOptions,
      personaOptions,
    )).toEqual({ codex: { fastMode } });
    expect(resolveProviderOptionSource(
      'codex.fastMode',
      stepOptions,
      [],
      configOptions,
      undefined,
      'project',
    )).toBe('step');
  });

  it('resolves Codex fastMode from persona when the step does not set it', () => {
    const personaOptions = asProviderOptions({ codex: { fastMode: false } });
    const configOptions = asProviderOptions({ codex: { fastMode: true } });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      configOptions,
      undefined,
      personaOptions,
    )).toEqual({ codex: { fastMode: false } });
    expect(resolveProviderOptionSource(
      'codex.fastMode',
      undefined,
      [{ source: 'persona_providers', options: personaOptions }],
      configOptions,
      undefined,
      'project',
    )).toBe('persona_providers');
  });

  it('keeps an env-origin Codex fastMode value ahead of lower-priority layers', () => {
    const configOptions = asProviderOptions({ codex: { fastMode: true } });
    const stepOptions = asProviderOptions({ codex: { fastMode: false } });
    const originResolver = (path: string) => (path === 'codex.fastMode' ? 'env' : 'local');

    expect(resolveEffectiveProviderOptions(
      'project',
      originResolver,
      configOptions,
      stepOptions,
    )).toEqual({ codex: { fastMode: true } });
    expect(resolveProviderOptionSource(
      'codex.fastMode',
      stepOptions,
      [],
      configOptions,
      originResolver,
      'project',
    )).toBe('env');
  });

  it('Codex Skill inheritance is resolved independently per scope', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'codex.skills.repo' ? 'env' : 'local'),
      {
        codex: { skills: { repo: false, user: false } },
      },
      {
        codex: { skills: { repo: true } },
      },
      {
        codex: { skills: { user: true } },
      },
    );

    expect(result).toEqual({
      codex: { skills: { repo: false, user: true } },
    });
  });

  it('permissionControl is resolved with normal provider-option precedence', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'codex.permissionControl' ? 'env' : 'local'),
      {
        codex: { permissionControl: 'takt' },
      },
      {
        codex: { permissionControl: 'codex' },
      },
    );

    expect(result).toEqual({
      codex: { permissionControl: 'takt' },
    });
  });

  it('readonlyPermissionBase is resolved with normal provider-option precedence', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'codex.readonlyPermissionBase' ? 'env' : 'local'),
      asProviderOptions({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'config-base' } }),
      asProviderOptions({ codex: { readonlyPermissionBase: 'step-base' } }),
      asProviderOptions({ codex: { readonlyPermissionBase: 'persona-base' } }),
      'codex',
    )).toEqual({
      codex: { permissionControl: 'codex', readonlyPermissionBase: 'config-base' },
    });
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'config-base' } }),
      asProviderOptions({ codex: { readonlyPermissionBase: 'step-base' } }),
      asProviderOptions({ codex: { readonlyPermissionBase: 'persona-base' } }),
      'codex',
    )).toEqual({
      codex: { permissionControl: 'codex', readonlyPermissionBase: 'step-base' },
    });
    expect(mergeProviderOptions(
      asProviderOptions({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'global-base' } }),
      asProviderOptions({ codex: { readonlyPermissionBase: 'project-base' } }),
    )).toEqual({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'project-base' } });
  });

  it('rejects readonlyPermissionBase without permission_control codex', () => {
    expect(() => resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({ codex: { permissionControl: 'takt', readonlyPermissionBase: 'takt-review-p2' } }),
      undefined,
      undefined,
      'codex',
    )).toThrow(/readonly_permission_base.*permission_control/);
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'takt-review-p2' } }),
      undefined,
      undefined,
      'codex',
    )).toEqual({ codex: { permissionControl: 'codex', readonlyPermissionBase: 'takt-review-p2' } });
  });

  it.each([true, false])(
    'keeps permissionControl=codex with networkAccess=%s across merge and effective resolution',
    (networkAccess) => {
      expect(mergeProviderOptions(
        { codex: { networkAccess } },
        { codex: { permissionControl: 'codex' } },
      )).toEqual({ codex: { networkAccess, permissionControl: 'codex' } });

      expect(resolveEffectiveProviderOptions(
        'project',
        undefined,
        { codex: { networkAccess } },
        { codex: { permissionControl: 'codex' } },
      )).toEqual({ codex: { networkAccess, permissionControl: 'codex' } });
    },
  );

  it('Claude Skill enabled resolves false from config even when other Claude leaves come from the step', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'claude.skills.enabled' ? 'env' : 'local'),
      {
        claude: { skills: { enabled: false }, effort: 'medium' },
      } as StepProviderOptions,
      {
        claude: { skills: { enabled: true }, effort: 'high' },
      } as StepProviderOptions,
    );

    expect(result).toEqual({
      claude: { skills: { enabled: false }, effort: 'high' },
    });
  });

  it('falls back to step precedence for local/global sources', () => {
    const result = resolveEffectiveProviderOptions(
      'global',
      undefined,
      { claude: { sandbox: { allowUnsandboxedCommands: true } } },
      { claude: { sandbox: { excludedCommands: ['./gradlew'] } } },
    );

    expect(result).toEqual({
      claude: {
        sandbox: {
          allowUnsandboxedCommands: true,
          excludedCommands: ['./gradlew'],
        },
      },
    });
  });

  it('env origin は codex.reasoningEffort、claude.effort、DeepSeek reasoningEffort にも適用される', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => {
        if (
          path === 'codex.reasoningEffort'
          || path === 'claude.effort'
          || path === 'deepseekHarness.reasoningEffort'
        ) {
          return 'env';
        }
        return 'local';
      },
      asProviderOptions({
        codex: { reasoningEffort: 'high' },
        claude: { effort: 'medium' },
        deepseekHarness: { reasoningEffort: 'max' },
      }),
      {
        codex: { reasoningEffort: 'low' },
        claude: { effort: 'low' },
      },
    );

    expect(result).toEqual({
      codex: { reasoningEffort: 'high' },
      claude: { effort: 'medium' },
      deepseekHarness: { reasoningEffort: 'max' },
    });
  });

  it('baseUrl は step > persona > config の優先で解決される', () => {
    const configOptions = {
      codex: { baseUrl: 'http://config.example.test/v1' },
      claude: { baseUrl: 'http://config.example.test' },
    } as unknown as StepProviderOptions;
    const personaOptions = {
      codex: { baseUrl: 'http://persona.example.test/v1' },
      claude: { baseUrl: 'http://persona.example.test' },
    } as unknown as StepProviderOptions;
    const stepOptions = {
      codex: { baseUrl: 'http://step.example.test/v1' },
      claude: { baseUrl: 'http://step.example.test' },
    } as unknown as StepProviderOptions;

    const result = resolveEffectiveProviderOptions(
      'project',
      undefined,
      configOptions,
      stepOptions,
      personaOptions,
    );

    expect(result).toEqual({
      codex: { baseUrl: 'http://step.example.test/v1' },
      claude: { baseUrl: 'http://step.example.test' },
    });
  });

  it('baseUrl は env origin の config より step を優先する', () => {
    const configOptions = {
      codex: { baseUrl: 'http://env.example.test/v1' },
      claude: { baseUrl: 'http://env.example.test' },
    } as unknown as StepProviderOptions;
    const stepOptions = {
      codex: { baseUrl: 'http://step.example.test/v1' },
      claude: { baseUrl: 'http://step.example.test' },
    } as unknown as StepProviderOptions;

    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (
        path === 'codex.baseUrl' || path === 'claude.baseUrl' ? 'env' : 'local'
      ),
      configOptions,
      stepOptions,
    );

    expect(result).toEqual({
      codex: { baseUrl: 'http://step.example.test/v1' },
      claude: { baseUrl: 'http://step.example.test' },
    });

    // Given baseUrl has env origin and step value, When resolve, Then source is step
    expect(resolveProviderOptionSource(
      'codex.baseUrl',
      stepOptions,
      [],
      configOptions,
      (path) => (path === 'codex.baseUrl' ? 'env' : 'local'),
      'project',
    )).toBe('step');
  });

  it('env origin は opencode.variant の leaf にも適用される', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'opencode.variant' ? 'env' : 'local'),
      {
        opencode: {
          networkAccess: true,
          variant: 'env-high',
        },
      },
      {
        opencode: {
          networkAccess: false,
          variant: 'step-low',
        },
      },
    );

    expect(result).toEqual({
      opencode: {
        networkAccess: false,
        variant: 'env-high',
      },
    });

    // Given opencode variant has env origin, When resolve, Then source is env
    expect(resolveProviderOptionSource(
      'opencode.variant',
      { opencode: { variant: 'step-low' } },
      [],
      { opencode: { variant: 'env-high' } },
      (path) => (path === 'opencode.variant' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  it('env origin は opencode.allowedTools の leaf にも適用される', () => {
    const configOptions: StepProviderOptions = {
      opencode: {
        allowedTools: ['read', 'grep'],
        variant: 'env-high',
      },
    };
    const stepOptions: StepProviderOptions = {
      opencode: {
        allowedTools: ['read', 'edit'],
        variant: 'step-low',
      },
    };

    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'opencode.allowedTools' ? 'env' : 'local'),
      configOptions,
      stepOptions,
    );

    expect(result).toEqual({
      opencode: {
        allowedTools: ['read', 'grep'],
        variant: 'step-low',
      },
    });

    // Given opencode allowedTools has env origin, When resolve, Then source is env
    expect(resolveProviderOptionSource(
      'opencode.allowedTools',
      stepOptions,
      [],
      configOptions,
      (path) => (path === 'opencode.allowedTools' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  it('resolves OpenCode read-only external directories from the effective provider options', () => {
    const options: StepProviderOptions = { opencode: { readonlyDirectories: ['/refs/api'] } };
    expect(resolveEffectiveProviderOptions('project', undefined, options, undefined)).toEqual({
      opencode: { readonlyDirectories: ['/refs/api'] },
    });
    expect(resolveProviderOptionSource(
      'opencode.readonlyDirectories', undefined, [], options, undefined, 'project',
    )).toBe('project');
  });

  it('kiro.agent は step > persona > config の優先で解決される', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { agent: 'config-agent' } },
      { kiro: { agent: 'step-agent' } },
      { kiro: { agent: 'persona-agent' } },
    )).toEqual({
      kiro: { agent: 'step-agent' },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { agent: 'config-agent' } },
      undefined,
      { kiro: { agent: 'persona-agent' } },
    )).toEqual({
      kiro: { agent: 'persona-agent' },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { agent: 'config-agent' } },
      undefined,
      undefined,
    )).toEqual({
      kiro: { agent: 'config-agent' },
    });

    // Given kiro agent on step, When resolve, Then source is step
    expect(resolveProviderOptionSource(
      'kiro.agent',
      { kiro: { agent: 'step-agent' } },
      [],
      { kiro: { agent: 'config-agent' } },
      undefined,
      'project',
    )).toBe('step');
  });

  it('kiro.agent のみ指定でも結果は undefined にならない', () => {
    const result = resolveEffectiveProviderOptions(
      'global',
      undefined,
      { kiro: { agent: 'global-agent' } },
      { kiro: { agent: 'step-agent' } },
    );

    expect(result).toBeDefined();
    expect(result?.kiro).toEqual({ agent: 'step-agent' });
  });

  it('env origin は kiro.agent の leaf にも適用される', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'kiro.agent' ? 'env' : 'local'),
      { kiro: { agent: 'env-agent' } },
      { kiro: { agent: 'step-agent' } },
    );

    expect(result).toEqual({
      kiro: { agent: 'env-agent' },
    });

    // Given kiro agent has env origin, When resolve, Then source is env
    expect(resolveProviderOptionSource(
      'kiro.agent',
      { kiro: { agent: 'step-agent' } },
      [],
      { kiro: { agent: 'env-agent' } },
      (path) => (path === 'kiro.agent' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  it('kiro.effort は step > persona > config の優先で解決される', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { effort: 'low' } },
      { kiro: { effort: 'high' } },
      { kiro: { effort: 'medium' } },
    )).toEqual({
      kiro: { effort: 'high' },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { effort: 'low' } },
      undefined,
      { kiro: { effort: 'medium' } },
    )).toEqual({
      kiro: { effort: 'medium' },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { effort: 'low' } },
      undefined,
      undefined,
    )).toEqual({
      kiro: { effort: 'low' },
    });

    // Given kiro effort on step, When resolve, Then source is step
    expect(resolveProviderOptionSource(
      'kiro.effort',
      { kiro: { effort: 'high' } },
      [],
      { kiro: { effort: 'low' } },
      undefined,
      'project',
    )).toBe('step');
  });

  it('kiro.mode は step > persona > config の優先で解決される', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { mode: 'default' } },
      { kiro: { mode: 'spec' } },
      { kiro: { mode: 'default' } },
    )).toEqual({
      kiro: { mode: 'spec' },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { mode: 'spec' } },
      undefined,
      { kiro: { mode: 'default' } },
    )).toEqual({
      kiro: { mode: 'default' },
    });

    expect(resolveProviderOptionSource(
      'kiro.mode',
      { kiro: { mode: 'spec' } },
      [],
      { kiro: { mode: 'default' } },
      undefined,
      'project',
    )).toBe('step');
  });

  it('env origin の kiro.mode は step/persona より優先される', () => {
    // selectProviderValue は origin が env/cli の config 値を step/persona より
    // 優先する。env の spec と step/persona の default が競合したとき実効値は spec。
    expect(resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'kiro.mode' ? 'env' : 'local'),
      { kiro: { mode: 'spec' } },
      { kiro: { mode: 'default' } },
      { kiro: { mode: 'default' } },
    )).toEqual({
      kiro: { mode: 'spec' },
    });

    expect(resolveProviderOptionSource(
      'kiro.mode',
      { kiro: { mode: 'default' } },
      [],
      { kiro: { mode: 'spec' } },
      (path: string) => (path === 'kiro.mode' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  // trust_workspace はワークスペース定義の hooks/MCP プロセス起動を許可する
  // 信頼付与なので、どのレイヤーの false も他レイヤーの true を上書きできない
  // 拒否優先（deny-wins）で解決する。ユーザーの拒否をリポジトリ/ワークフローが
  // 覆せないことが要件。
  it('kiro.trustWorkspace はどのレイヤーの false も優先される deny-wins で解決される', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: false } },
      { kiro: { trustWorkspace: true } },
    )).toEqual({
      kiro: { trustWorkspace: false },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { trustWorkspace: false } },
      undefined,
      { kiro: { trustWorkspace: true } },
    )).toEqual({
      kiro: { trustWorkspace: false },
    });

    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: true } },
      undefined,
    )).toBeUndefined();
  });

  // trust_workspace はワークスペース定義の hooks/MCP の実行を許可する付与なので、
  // リポジトリにコミットされる設定（project config / step / persona / promotion）
  // は自分自身に信頼を与えられない。true の付与が効くのはユーザー管理のレイヤー
  // （global config / env / CLI オーバーライド）だけで、false はどのレイヤーでも
  // 拒否として効く。
  it('kiro.trustWorkspace の true が効くのはユーザー管理のレイヤーだけ', () => {
    // project source の config true は付与にならない（step/persona の true も同様）。
    expect(resolveEffectiveProviderOptions(
      'project',
      undefined,
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: true } },
    )).toBeUndefined();

    // ただし global config の true も step の false の拒否は覆せない。
    expect(resolveEffectiveProviderOptions(
      'global',
      undefined,
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: false } },
      undefined,
    )).toEqual({
      kiro: { trustWorkspace: false },
    });
    expect(resolveEffectiveProviderOptions(
      'global',
      undefined,
      { kiro: { trustWorkspace: true } },
      undefined,
      { kiro: { trustWorkspace: true } },
    )).toEqual({
      kiro: { trustWorkspace: true },
    });

    // env/CLI origin の true もユーザー管理なので付与される。
    expect(resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'kiro.trustWorkspace' ? 'env' : 'local'),
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: true } },
      undefined,
    )).toEqual({
      kiro: { trustWorkspace: true },
    });
  });

  it('mergeProviderOptions でも kiro.trustWorkspace の false は後続レイヤーの true を抑止する', () => {
    // global config の false が project config の true に覆されない（deny-wins）。
    expect(mergeProviderOptions(
      asProviderOptions({ kiro: { trustWorkspace: false } }),
      asProviderOptions({ kiro: { trustWorkspace: true } }),
    )).toEqual({ kiro: { trustWorkspace: false } });

    expect(mergeProviderOptions(
      asProviderOptions({ kiro: { trustWorkspace: true } }),
      asProviderOptions({ kiro: { trustWorkspace: false } }),
    )).toEqual({ kiro: { trustWorkspace: false } });

    expect(mergeProviderOptions(
      asProviderOptions({ kiro: { trustWorkspace: true } }),
      asProviderOptions({ kiro: { effort: 'low' } }),
    )).toEqual({ kiro: { trustWorkspace: true, effort: 'low' } });
  });

  it('env origin の kiro.trustWorkspace は step/persona より優先される', () => {
    expect(resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'kiro.trustWorkspace' ? 'env' : 'local'),
      { kiro: { trustWorkspace: false } },
      { kiro: { trustWorkspace: true } },
      { kiro: { trustWorkspace: true } },
    )).toEqual({
      kiro: { trustWorkspace: false },
    });

    expect(resolveProviderOptionSource(
      'kiro.trustWorkspace',
      { kiro: { trustWorkspace: true } },
      [],
      { kiro: { trustWorkspace: false } },
      (path: string) => (path === 'kiro.trustWorkspace' ? 'env' : 'local'),
      'project',
    )).toBe('env');
  });

  // deny-wins で実効値が false になるとき、source は true を設定した
  // レイヤーではなく拒否したレイヤーを指す。config/step/persona のどの
  // レイヤーが拒否しても、そのレイヤーが source として報告される。
  it('kiro.trustWorkspace の source は deny-wins で拒否したレイヤーを示す', () => {
    expect(resolveProviderOptionSource(
      'kiro.trustWorkspace',
      { kiro: { trustWorkspace: true } },
      [],
      { kiro: { trustWorkspace: false } },
      (path: string) => (path === 'kiro.trustWorkspace' ? 'local' : 'default'),
      'project',
    )).toBe('project');

    expect(resolveProviderOptionSource(
      'kiro.trustWorkspace',
      { kiro: { trustWorkspace: false } },
      [],
      { kiro: { trustWorkspace: true } },
      (path: string) => (path === 'kiro.trustWorkspace' ? 'local' : 'default'),
      'project',
    )).toBe('step');

    expect(resolveProviderOptionSource(
      'kiro.trustWorkspace',
      { kiro: { trustWorkspace: true } },
      [{ source: 'persona_providers', options: { kiro: { trustWorkspace: false } } }],
      { kiro: { trustWorkspace: true } },
      (path: string) => (path === 'kiro.trustWorkspace' ? 'local' : 'default'),
      'project',
    )).toBe('persona_providers');
  });

  // promotion でも deny-wins は成立する。env/cli 由来の基準値保護フィルタが
  // ラダー側の false を捨てると拒否が実行用オプションへ届かないため、
  // 拒否値はフィルタを通過させる。基準側の false は source も保持する。
  it('promotion の kiro.trustWorkspace でも拒否値はフィルタを通過し source は拒否側を指す', () => {
    const promotedRefusal = resolvePromotionProviderOptions(
      {
        providerOptions: { kiro: { trustWorkspace: true } },
        providerOptionsSources: { 'kiro.trustWorkspace': 'env' },
      },
      { kiro: { trustWorkspace: false } },
    );
    expect(promotedRefusal.providerOptions?.kiro?.trustWorkspace).toBe(false);
    expect(promotedRefusal.providerOptionsSources?.['kiro.trustWorkspace']).toBe('promotion');

    const retainedRefusal = resolvePromotionProviderOptions(
      {
        providerOptions: { kiro: { trustWorkspace: false } },
        providerOptionsSources: { 'kiro.trustWorkspace': 'global' },
      },
      { kiro: { trustWorkspace: true } },
    );
    expect(retainedRefusal.providerOptions?.kiro?.trustWorkspace).toBe(false);
    expect(retainedRefusal.providerOptionsSources?.['kiro.trustWorkspace']).toBe('global');

    // 拒否値以外は従来どおり env/cli 由来の基準値を promotion が上書きしない。
    const filteredGrant = resolvePromotionProviderOptions(
      {
        providerOptions: { kiro: { effort: 'low' } },
        providerOptionsSources: { 'kiro.effort': 'env' },
      },
      { kiro: { effort: 'high' } },
    );
    expect(filteredGrant.providerOptions?.kiro?.effort).toBe('low');
    expect(filteredGrant.providerOptionsSources?.['kiro.effort']).toBe('env');
  });

  // promotion はワークフロー定義由来のレイヤーなので trust_workspace の true
  // 付与はできない（ワークフローファイルが自分自身に信頼を与えられないよう）。
  // false の拒否だけが promotion を通過する。
  it('promotion の kiro.trustWorkspace: true はフィルタで落ちる', () => {
    const granted = resolvePromotionProviderOptions(
      { providerOptions: undefined, providerOptionsSources: {} },
      { kiro: { trustWorkspace: true } },
    );
    expect(granted.providerOptions?.kiro?.trustWorkspace).toBeUndefined();
    expect(granted.providerOptionsSources?.['kiro.trustWorkspace']).toBeUndefined();

    const refused = resolvePromotionProviderOptions(
      { providerOptions: undefined, providerOptionsSources: {} },
      { kiro: { trustWorkspace: false } },
    );
    expect(refused.providerOptions?.kiro?.trustWorkspace).toBe(false);
    expect(refused.providerOptionsSources?.['kiro.trustWorkspace']).toBe('promotion');
  });

  it('kiro.effort のみ指定でも結果は undefined にならない', () => {
    const result = resolveEffectiveProviderOptions(
      'global',
      undefined,
      { kiro: { effort: 'low' } },
      { kiro: { effort: 'high' } },
    );

    expect(result).toBeDefined();
    expect(result?.kiro).toEqual({ effort: 'high' });
  });

  it('devin.guards.callTimeoutMs は step が config より優先され結果に出る', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      undefined,
      { devin: { guards: { callTimeoutMs: 120_000 } } },
      { devin: { guards: { callTimeoutMs: 240_000 } } },
    );

    expect(result).toEqual({
      devin: { guards: { callTimeoutMs: 240_000 } },
    });
  });

  it('env origin は devin.guards.callTimeoutMs の leaf にも適用される', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'devin.guards.callTimeoutMs' ? 'env' : 'local'),
      { devin: { guards: { callTimeoutMs: 120_000 } } },
      { devin: { guards: { callTimeoutMs: 240_000 } } },
    );

    expect(result).toEqual({
      devin: { guards: { callTimeoutMs: 120_000 } },
    });
  });

  it('mergeProviderOptions は devin.guards を leaf 単位でマージする', () => {
    expect(mergeProviderOptions(
      { devin: { guards: { callTimeoutMs: 120_000 } } },
      { devin: { guards: { callTimeoutMs: 240_000 } } },
    )?.devin?.guards).toEqual({ callTimeoutMs: 240_000 });

    expect(mergeProviderOptions(
      { devin: { guards: { callTimeoutMs: 120_000 } } },
      {},
    )?.devin?.guards).toEqual({ callTimeoutMs: 120_000 });
  });

  it('空 sandbox object は step の leaf を潰さない', () => {
    const result = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'claude.sandbox' ? 'env' : 'local'),
      {
        claude: { sandbox: {} },
      },
      {
        claude: { sandbox: { excludedCommands: ['./gradlew'] } },
      },
    );

    expect(result).toEqual({
      claude: {
        sandbox: {
          excludedCommands: ['./gradlew'],
        },
      },
    });
  });
});

describe('resolveEffectiveTeamLeaderPartProviderOptions', () => {
  it('non-Claude part では claude.allowedTools を除去しつつ他の providerOptions は維持する', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        opencode: { networkAccess: true },
        claude: {
          allowedTools: ['Read', 'Glob'],
          skills: { enabled: false },
          sandbox: { allowUnsandboxedCommands: true },
        },
      },
      {
        opencode: { networkAccess: false },
        claude: {
          allowedTools: ['Read', 'Edit'],
          sandbox: { excludedCommands: ['./gradlew'] },
        },
      },
      'opencode',
      undefined,
    );

    expect(result).toEqual({
      opencode: { networkAccess: false },
      claude: {
        skills: { enabled: false },
        sandbox: {
          allowUnsandboxedCommands: true,
          excludedCommands: ['./gradlew'],
        },
      },
    });
  });

  it('Pi part keeps thinkingLevel while removing Claude allowed tools', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        pi: { thinkingLevel: 'medium' },
        claude: { allowedTools: ['Read', 'Glob'] },
      },
      {
        pi: { thinkingLevel: 'high' },
        claude: { allowedTools: ['Read', 'Edit'] },
      },
      'pi',
      ['Read', 'Edit'],
    );

    expect(result?.pi?.thinkingLevel).toBe('high');
    expect(result?.claude?.allowedTools).toBeUndefined();
  });

  it('Claude part で part_allowed_tools 未指定なら merged claude.allowedTools を維持する', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        claude: {
          allowedTools: ['Read', 'Glob'],
          sandbox: { allowUnsandboxedCommands: true },
        },
      },
      {
        claude: {
          allowedTools: ['Read', 'Edit'],
        },
      },
      'claude',
      undefined,
    );

    expect(result).toEqual({
      claude: {
        allowedTools: ['Read', 'Edit'],
        sandbox: { allowUnsandboxedCommands: true },
      },
    });
  });

  it('claude.allowedTools 除去経路でも kiro.agent は維持される', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      { kiro: { agent: 'config-agent' } },
      {
        kiro: { agent: 'step-agent' },
        claude: {
          allowedTools: ['Read', 'Edit'],
          skills: { enabled: false },
        },
      },
      'kiro',
      ['Read', 'Edit', 'Write'],
    );

    expect(result).toEqual({
      kiro: { agent: 'step-agent' },
      claude: { skills: { enabled: false } },
    });
  });

  it('part_allowed_tools を runtime で渡す場合は Claude part でも claude.allowedTools を除去する', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        claude: {
          allowedTools: ['Read', 'Glob'],
          sandbox: { allowUnsandboxedCommands: true },
        },
      },
      {
        claude: {
          allowedTools: ['Read', 'Edit'],
          skills: { enabled: false },
          sandbox: { excludedCommands: ['./gradlew'] },
        },
      },
      'claude',
      ['Read', 'Edit', 'Write'],
    );

    expect(result).toEqual({
      claude: {
        skills: { enabled: false },
        sandbox: {
          allowUnsandboxedCommands: true,
          excludedCommands: ['./gradlew'],
        },
      },
    });
  });

  it.each(['claude', 'claude-headless'] as const)(
    '%s part で part_allowed_tools を渡しても claude.permissions の両 leaf を維持し claude.allowedTools だけ除去する',
    (provider) => {
      const result = resolveEffectiveTeamLeaderPartProviderOptions(
        'project',
        undefined,
        { claude: { permissions: { importUserReadDeny: false } } },
        {
          claude: {
            allowedTools: ['Read', 'Edit'],
            permissions: { deny: ['Read(./.env)'] },
          },
        },
        provider,
        ['Read', 'Edit'],
      );

      expect(result).toEqual({
        claude: {
          permissions: { deny: ['Read(./.env)'], importUserReadDeny: false },
        },
      });
    },
  );

  it('Claude の allowedTools を扱わない provider の part でも claude.permissions と他 provider のキーを維持する', () => {
    const result = resolveEffectiveTeamLeaderPartProviderOptions(
      'project',
      undefined,
      {
        opencode: { networkAccess: false },
        claude: { permissions: { deny: ['Read(./.env)'] } },
      },
      undefined,
      'opencode',
      undefined,
    );

    expect(result).toEqual({
      opencode: { networkAccess: false },
      claude: { permissions: { deny: ['Read(./.env)'] } },
    });
  });
});

describe('resolveProviderOptionSource', () => {
  it('Given step has value, When resolve, Then source is step', () => {
    const source = resolveProviderOptionSource(
      'claude.effort',
      { claude: { effort: 'xhigh' } },
      [],
      undefined,
      undefined,
      undefined,
    );
    expect(source).toBe('step');
  });

  it('Given persona has value and step absent, When resolve, Then source is persona_providers', () => {
    const source = resolveProviderOptionSource(
      'claude.effort',
      undefined,
      [{ source: 'persona_providers', options: { claude: { effort: 'high' } } }],
      undefined,
      undefined,
      undefined,
    );
    expect(source).toBe('persona_providers');
  });

  it('Given only config has value (no resolver), When resolve, Then source derives from configSource', () => {
    expect(
      resolveProviderOptionSource(
        'claude.effort',
        undefined,
        [],
        { claude: { effort: 'medium' } },
        undefined,
        'project',
      ),
    ).toBe('project');
    expect(
      resolveProviderOptionSource(
        'claude.effort',
        undefined,
        [],
        { claude: { effort: 'medium' } },
        undefined,
        'global',
      ),
    ).toBe('global');
    expect(
      resolveProviderOptionSource(
        'claude.effort',
        undefined,
        [],
        { claude: { effort: 'medium' } },
        undefined,
        'default',
      ),
    ).toBe('default');
  });

  it('Given env/cli origin with config value, Then config wins over step/layers (mirrors selectProviderValue)', () => {
    const source = resolveProviderOptionSource(
      'claude.effort',
      { claude: { effort: 'xhigh' } },
      [{ source: 'persona_providers', options: { claude: { effort: 'high' } } }],
      { claude: { effort: 'low' } },
      () => 'cli',
      'project',
    );
    expect(source).toBe('cli');
  });

  it('Given nothing set, When resolve, Then undefined', () => {
    expect(
      resolveProviderOptionSource(
        'claude.effort',
        undefined,
        [],
        undefined,
        undefined,
        undefined,
      ),
    ).toBeUndefined();
  });

  it('Given resolver returns local for a path, When resolve, Then source maps to project', () => {
    const source = resolveProviderOptionSource(
      'codex.reasoningEffort',
      undefined,
      [],
      { codex: { reasoningEffort: 'high' } },
      (path) => (path === 'codex.reasoningEffort' ? 'local' : 'default'),
      undefined,
    );
    expect(source).toBe('project');
  });
});

describe('resolveProviderOptionsSources (all paths)', () => {
  it('returns only paths with a defined source', () => {
    const result = resolveProviderOptionsSources(
      { claude: { effort: 'xhigh' } },
      [{ source: 'persona_providers', options: {
        codex: { fastMode: false, permissionControl: 'codex', reasoningEffort: 'high' },
      } }],
      { copilot: { effort: 'medium' } },
      undefined,
      'global',
    );
    expect(result).toEqual({
      'claude.effort': 'step',
      'codex.fastMode': 'persona_providers',
      'codex.permissionControl': 'persona_providers',
      'codex.reasoningEffort': 'persona_providers',
      'copilot.effort': 'global',
    });
  });

  it('returns capabilities and provider_routing layer sources using merge precedence', () => {
    const result = resolveProviderOptionsSources(
      { kiro: { agent: 'step-agent' } },
      [
        {
          source: 'capabilities',
          options: {
            claude: { sandbox: { excludedCommands: ['rm'] } },
            codex: { reasoningEffort: 'medium' },
          },
        },
        {
          source: 'persona_providers',
          options: { codex: { networkAccess: false } },
        },
        {
          source: 'provider_routing.personas',
          options: { codex: { reasoningEffort: 'high' } },
        },
        {
          source: 'provider_routing.tags',
          options: {
            claude: { allowedTools: ['Read'] },
            opencode: { networkAccess: false },
          },
        },
        {
          source: 'provider_routing.tags',
          options: {
            claude: { allowedTools: ['Read', 'Edit'] },
            opencode: { networkAccess: true },
          },
        },
        {
          source: 'provider_routing.steps',
          options: { opencode: { variant: 'route-step' } },
        },
      ],
      { copilot: { effort: 'medium' } },
      undefined,
      'project',
    );

    expect(result).toEqual({
      'claude.allowedTools': 'provider_routing.tags',
      'claude.sandbox.excludedCommands': 'capabilities',
      'codex.networkAccess': 'persona_providers',
      'codex.reasoningEffort': 'provider_routing.personas',
      'opencode.networkAccess': 'provider_routing.tags',
      'opencode.variant': 'provider_routing.steps',
      'copilot.effort': 'project',
      'kiro.agent': 'step',
    });
  });

  it('includes Codex Skill scope sources independently', () => {
    const result = resolveProviderOptionsSources(
      { codex: { skills: { user: true } } },
      [],
      { codex: { skills: { repo: true, user: false } } },
      (path) => (path === 'codex.skills.repo' ? 'env' : 'default'),
      'env',
    );

    expect(result).toEqual({
      'codex.skills.repo': 'env',
      'codex.skills.user': 'step',
    });
  });

  it('includes kiro.agent in resolved sources when set', () => {
    const result = resolveProviderOptionsSources(
      { kiro: { agent: 'step-agent' } },
      [],
      undefined,
      undefined,
      undefined,
    );

    expect(result).toEqual({
      'kiro.agent': 'step',
    });
  });

  it('includes pi SDK options in resolved sources when set', () => {
    const result = resolveProviderOptionsSources(
      {
        pi: {
          extensions: ['npm:example-extension'],
          thinkingLevel: 'high',
          systemPromptMode: 'replace',
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      },
      [],
      undefined,
      undefined,
      undefined,
    );

    expect(result).toEqual({
      'pi.extensions': 'step',
      'pi.thinkingLevel': 'step',
      'pi.systemPromptMode': 'step',
      'pi.noExtensions': 'step',
      'pi.noSkills': 'step',
      'pi.noPromptTemplates': 'step',
      'pi.noThemes': 'step',
      'pi.noContextFiles': 'step',
    });
  });
});

describe('providerOptionsContract', () => {
  it('registers the OpenCode Skill leaf for env, trace and present-path resolution', () => {
    expect(PROVIDER_OPTIONS_ENV_SPECS).toContainEqual({ path: 'provider_options.opencode.skills.enabled', type: 'boolean' });
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.skills.enabled');
    expect(PROVIDER_OPTIONS_TRACKED_KEYS).toContain('provider_options.opencode.skills.enabled');
    expect(toProviderOptionsTracePath('opencode.skills.enabled')).toBe('provider_options.opencode.skills.enabled');
    expect(getPresentProviderOptionPaths({ opencode: { skills: { enabled: false } } })).toContain('opencode.skills.enabled');
    expect(getPresentProviderOptionPaths({ opencode: { skills: { enabled: undefined } } })).not.toContain('opencode.skills.enabled');
  });
  it('tracks Codex config profile through env, trace, internal, and present-path contracts', () => {
    expect(getPresentProviderOptionPaths(asProviderOptions({
      codex: { configProfile: 'automation-review' },
    }))).toContain('codex.configProfile');
    expect(toProviderOptionsTracePath('codex.configProfile'))
      .toBe('provider_options.codex.config_profile');
  });

  it('tracks Codex readonly permission base through env, trace, internal, and present-path contracts', () => {
    expect(PROVIDER_OPTIONS_ENV_SPECS).toContainEqual({
      path: 'provider_options.codex.readonly_permission_base',
      type: 'string',
    });
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.readonly_permission_base');
    expect(toProviderOptionsTracePath('codex.readonlyPermissionBase'))
      .toBe('provider_options.codex.readonly_permission_base');
    expect(getPresentProviderOptionPaths(asProviderOptions({
      codex: { readonlyPermissionBase: 'takt-review-p2' },
    }))).toContain('codex.readonlyPermissionBase');
    expect(getPresentProviderOptionPaths(asProviderOptions({
      codex: { readonlyPermissionBase: undefined },
    }))).not.toContain('codex.readonlyPermissionBase');
  });

  it('resolves Codex config profile with the same layer precedence as other leaves', () => {
    const resolved = resolveEffectiveProviderOptions(
      'project',
      (path: string) => (path === 'codex.configProfile' ? 'env' : 'local'),
      asProviderOptions({ codex: { configProfile: 'project-profile', permissionControl: 'codex' } }),
      asProviderOptions({ codex: { configProfile: 'step-profile' } }),
      asProviderOptions({ codex: { configProfile: 'config-profile' } }),
    );

    expect(resolved).toEqual({
      codex: { configProfile: 'project-profile', permissionControl: 'codex' },
    });
    expect(mergeProviderOptions(
      asProviderOptions({ codex: { configProfile: 'global-profile' } }),
      asProviderOptions({ codex: { configProfile: 'project-profile' } }),
    )).toEqual({ codex: { configProfile: 'project-profile' } });
  });

  it('reports Codex config profile origin and source', () => {
    const options = asProviderOptions({ codex: { configProfile: 'automation-review' } });
    const resolver = (path: string) => (path === 'codex.configProfile' ? 'env' : 'local');

    expect(resolveProviderOptionOrigin(resolver, 'codex.configProfile', 'project')).toBe('env');
    expect(resolveProviderOptionSource(
      'codex.configProfile',
      undefined,
      [],
      options,
      resolver,
      'project',
    )).toBe('env');
    expect(resolveProviderOptionsSources(undefined, [], options, resolver, 'project'))
      .toMatchObject({ 'codex.configProfile': 'env' });
  });

  it('reports Codex readonly permission base origin and source', () => {
    const options = asProviderOptions({
      codex: { permissionControl: 'codex', readonlyPermissionBase: 'takt-review-p2' },
    });
    const resolver = (path: string) => (path === 'codex.readonlyPermissionBase' ? 'env' : 'local');

    expect(resolveProviderOptionOrigin(resolver, 'codex.readonlyPermissionBase', 'project')).toBe('env');
    expect(resolveProviderOptionSource(
      'codex.readonlyPermissionBase',
      undefined,
      [],
      options,
      resolver,
      'project',
    )).toBe('env');
    expect(resolveProviderOptionsSources(undefined, [], options, resolver, 'project'))
      .toMatchObject({ 'codex.readonlyPermissionBase': 'env' });
  });

  it('provider_options contract paths stay aligned across env and trace definitions', () => {
    const envPaths = new Set(PROVIDER_OPTIONS_ENV_SPECS.map((spec) => spec.path));

    expect(envPaths).toEqual(new Set([
      'provider_options',
      'provider_options.codex.base_url',
      'provider_options.codex.fast_mode',
      'provider_options.codex.network_access',
      'provider_options.codex.permission_control',
      'provider_options.codex.config_profile',
      'provider_options.codex.readonly_permission_base',
      'provider_options.codex.reasoning_effort',
      'provider_options.codex.guards.call_timeout_ms',
      'provider_options.codex.skills.repo',
      'provider_options.codex.skills.user',
      'provider_options.opencode.network_access',
      'provider_options.opencode.skills.enabled',
      'provider_options.opencode.variant',
      'provider_options.opencode.allowed_tools',
      'provider_options.opencode.readonly_directories',
      'provider_options.opencode.guards.profile',
      'provider_options.opencode.guards.model_profiles',
      'provider_options.opencode.guards.call_timeout_ms',
      'provider_options.opencode.guards.event_limit',
      'provider_options.opencode.guards.text_byte_limit',
      'provider_options.opencode.guards.reasoning_byte_limit',
      'provider_options.claude.base_url',
      'provider_options.claude.effort',
      'provider_options.claude.guards.call_timeout_ms',
      'provider_options.claude.skills.enabled',
      'provider_options.claude.sandbox.allow_unsandboxed_commands',
      'provider_options.claude.sandbox.excluded_commands',
      'provider_options.claude.permissions.deny',
      'provider_options.claude.permissions.import_user_read_deny',
      'provider_options.claude_terminal.backend',
      'provider_options.claude_terminal.guards.call_timeout_ms',
      'provider_options.claude_terminal.timeout_ms',
      'provider_options.claude_terminal.keep_session',
      'provider_options.claude_terminal.transcript_poll_interval_ms',
      'provider_options.copilot.effort',
      'provider_options.copilot.guards.call_timeout_ms',
      'provider_options.kiro.agent',
      'provider_options.kiro.effort',
      'provider_options.kiro.mode',
      'provider_options.kiro.trust_workspace',
      'provider_options.kiro.guards.call_timeout_ms',
      'provider_options.cursor.guards.call_timeout_ms',
      'provider_options.deepseek_harness.base_url',
      'provider_options.deepseek_harness.max_tokens',
      'provider_options.deepseek_harness.request_timeout_ms',
      'provider_options.deepseek_harness.shutdown_timeout_ms',
      'provider_options.deepseek_harness.reasoning_effort',
      'provider_options.deepseek_harness.plugins',
      'provider_options.devin.guards.call_timeout_ms',
      'provider_options.pi.extensions',
      'provider_options.pi.thinking_level',
      'provider_options.pi.system_prompt_mode',
      'provider_options.pi.guards.call_timeout_ms',
      'provider_options.pi.no_extensions',
      'provider_options.pi.no_skills',
      'provider_options.pi.no_prompt_templates',
      'provider_options.pi.no_themes',
      'provider_options.pi.no_context_files',
    ]));
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.base_url');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.fast_mode');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.claude.base_url');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.claude.allowed_tools');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.claude.skills.enabled');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.reasoning_effort');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.permission_control');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.readonly_permission_base');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.skills.repo');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.codex.skills.user');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.variant');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.allowed_tools');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.readonly_directories');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.guards');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.guards.model_profiles');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.opencode.guards.event_limit');
    expect(PROVIDER_OPTIONS_TRACKED_KEYS).toContain('provider_options.opencode.guards.event_limit');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.copilot.effort');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.copilot.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.claude_terminal.timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.claude_terminal.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro.agent');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro.effort');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro.mode');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro.trust_workspace');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.kiro.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.cursor.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.deepseek_harness');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.deepseek_harness.base_url');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.deepseek_harness.reasoning_effort');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.deepseek_harness.plugins');
    expect(PROVIDER_OPTIONS_TRACKED_KEYS).toContain('provider_options.deepseek_harness.plugins');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.guards.call_timeout_ms');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.extensions');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.thinking_level');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.no_extensions');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.no_skills');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.no_prompt_templates');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.no_themes');
    expect(PROVIDER_OPTIONS_TRACE_PATHS).toContain('provider_options.pi.no_context_files');
    expect(PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS).toEqual([
      'provider_options.codex.base_url',
      'provider_options.claude.base_url',
      'provider_options.deepseek_harness.base_url',
      'provider_options.deepseek_harness.plugins',
    ]);
  });

  it('tracked keys do not contain duplicate paths', () => {
    expect(PROVIDER_OPTIONS_TRACKED_KEYS).toHaveLength(new Set(PROVIDER_OPTIONS_TRACKED_KEYS).size);
  });

  it('maps internal provider option paths to traced-config paths', () => {
    expect(toProviderOptionsTracePath('codex.baseUrl'))
      .toBe('provider_options.codex.base_url');
    expect(toProviderOptionsTracePath('codex.fastMode'))
      .toBe('provider_options.codex.fast_mode');
    expect(toProviderOptionsTracePath('claude.baseUrl'))
      .toBe('provider_options.claude.base_url');
    expect(toProviderOptionsTracePath('claude.sandbox.allowUnsandboxedCommands'))
      .toBe('provider_options.claude.sandbox.allow_unsandboxed_commands');
    expect(toProviderOptionsTracePath('claude.allowedTools'))
      .toBe('provider_options.claude.allowed_tools');
    expect(toProviderOptionsTracePath('claude.skills.enabled'))
      .toBe('provider_options.claude.skills.enabled');
    expect(toProviderOptionsTracePath('codex.reasoningEffort'))
      .toBe('provider_options.codex.reasoning_effort');
    expect(toProviderOptionsTracePath('codex.permissionControl'))
      .toBe('provider_options.codex.permission_control');
    expect(toProviderOptionsTracePath('codex.configProfile'))
      .toBe('provider_options.codex.config_profile');
    expect(toProviderOptionsTracePath('codex.guards.callTimeoutMs'))
      .toBe('provider_options.codex.guards.call_timeout_ms');
    expect(toProviderOptionsTracePath('codex.skills.repo'))
      .toBe('provider_options.codex.skills.repo');
    expect(toProviderOptionsTracePath('codex.skills.user'))
      .toBe('provider_options.codex.skills.user');
    expect(toProviderOptionsTracePath('opencode.variant'))
      .toBe('provider_options.opencode.variant');
    expect(toProviderOptionsTracePath('opencode.allowedTools'))
      .toBe('provider_options.opencode.allowed_tools');
    expect(toProviderOptionsTracePath('opencode.readonlyDirectories'))
      .toBe('provider_options.opencode.readonly_directories');
    expect(toProviderOptionsTracePath('opencode.guards.modelProfiles'))
      .toBe('provider_options.opencode.guards.model_profiles');
    expect(toProviderOptionsTracePath('opencode.guards.eventLimit'))
      .toBe('provider_options.opencode.guards.event_limit');
    expect(toProviderOptionsTracePath('claudeTerminal.transcriptPollIntervalMs'))
      .toBe('provider_options.claude_terminal.transcript_poll_interval_ms');
    expect(toProviderOptionsTracePath('kiro.agent'))
      .toBe('provider_options.kiro.agent');
    expect(toProviderOptionsTracePath('deepseekHarness.requestTimeoutMs'))
      .toBe('provider_options.deepseek_harness.request_timeout_ms');
    expect(toProviderOptionsTracePath('deepseekHarness.reasoningEffort'))
      .toBe('provider_options.deepseek_harness.reasoning_effort');
    expect(toProviderOptionsTracePath('deepseekHarness.plugins'))
      .toBe('provider_options.deepseek_harness.plugins');
    expect(toProviderOptionsTracePath('pi.extensions'))
      .toBe('provider_options.pi.extensions');
    expect(toProviderOptionsTracePath('pi.thinkingLevel'))
      .toBe('provider_options.pi.thinking_level');
    expect(toProviderOptionsTracePath('pi.noExtensions'))
      .toBe('provider_options.pi.no_extensions');
    expect(toProviderOptionsTracePath('pi.noSkills'))
      .toBe('provider_options.pi.no_skills');
    expect(toProviderOptionsTracePath('pi.noPromptTemplates'))
      .toBe('provider_options.pi.no_prompt_templates');
    expect(toProviderOptionsTracePath('pi.noThemes'))
      .toBe('provider_options.pi.no_themes');
    expect(toProviderOptionsTracePath('pi.noContextFiles'))
      .toBe('provider_options.pi.no_context_files');
  });

  it('enumerates only present provider option leaves', () => {
    expect(getPresentProviderOptionPaths({
      codex: {
        baseUrl: 'http://127.0.0.1:8787/v1',
        fastMode: false,
        networkAccess: true,
        permissionControl: 'takt',
        configProfile: 'automation-review',
        reasoningEffort: 'high',
        guards: { callTimeoutMs: 120_000 },
        skills: { repo: false, user: true },
      },
      opencode: {
        variant: 'high',
        allowedTools: ['read', 'grep'],
        guards: { eventLimit: 100_000 },
      },
      claude: {
        baseUrl: 'http://127.0.0.1:8787',
        effort: 'medium',
        guards: { callTimeoutMs: 180_000 },
        sandbox: { excludedCommands: ['rm -rf'] },
        skills: { enabled: false },
      },
      claudeTerminal: { backend: 'tmux', guards: { callTimeoutMs: 240_000 }, keepSession: false },
      copilot: { effort: 'high', guards: { callTimeoutMs: 300_000 } },
      cursor: { guards: { callTimeoutMs: 360_000 } },
    } as Parameters<typeof getPresentProviderOptionPaths>[0])).toEqual([
      'codex.baseUrl',
      'codex.fastMode',
      'codex.networkAccess',
      'codex.permissionControl',
      'codex.configProfile',
      'codex.reasoningEffort',
      'codex.guards.callTimeoutMs',
      'codex.skills.repo',
      'codex.skills.user',
      'opencode.variant',
      'opencode.allowedTools',
      'opencode.guards.eventLimit',
      'claude.baseUrl',
      'claude.effort',
      'claude.guards.callTimeoutMs',
      'claude.sandbox.excludedCommands',
      'claude.skills.enabled',
      'claudeTerminal.backend',
      'claudeTerminal.guards.callTimeoutMs',
      'claudeTerminal.keepSession',
      'copilot.effort',
      'copilot.guards.callTimeoutMs',
      'cursor.guards.callTimeoutMs',
    ]);
  });

  it('enumerates DeepSeek reasoning effort when present', () => {
    expect(getPresentProviderOptionPaths({
      deepseekHarness: { reasoningEffort: 'max' },
    } as Parameters<typeof getPresentProviderOptionPaths>[0])).toEqual(['deepseekHarness.reasoningEffort']);
  });

  it('enumerates DeepSeek plugin configuration as one tracked option', () => {
    expect(getPresentProviderOptionPaths({ deepseekHarness: {
      plugins: [{ id: 'trusted', source: 'https://example.test/plugin.git' }],
    } })).toEqual(['deepseekHarness.plugins']);
  });

  it('enumerates kiro.agent when present', () => {
    expect(getPresentProviderOptionPaths({
      kiro: { agent: 'planner-agent' },
    })).toEqual(['kiro.agent']);
  });

  it('does not enumerate kiro.agent for an empty kiro entry', () => {
    expect(getPresentProviderOptionPaths({
      kiro: {},
    })).toEqual([]);
  });

  it('enumerates pi SDK options when present', () => {
    const paths = getPresentProviderOptionPaths({
      pi: {
        guards: { callTimeoutMs: 420_000 },
        extensions: ['npm:example-extension'],
        thinkingLevel: 'high',
        systemPromptMode: 'replace',
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });

    expect(paths).toHaveLength(9);
    expect(paths).toEqual(expect.arrayContaining([
      'pi.extensions',
      'pi.thinkingLevel',
      'pi.systemPromptMode',
      'pi.guards.callTimeoutMs',
      'pi.noExtensions',
      'pi.noSkills',
      'pi.noPromptTemplates',
      'pi.noThemes',
      'pi.noContextFiles',
    ]));
  });

  it('does not enumerate Pi SDK options for an empty pi entry', () => {
    expect(getPresentProviderOptionPaths({
      pi: {},
    })).toEqual([]);
  });
});

describe('claude_terminal provider_options normalization', () => {
  it('Given snake_case claude_terminal options, When normalizeProviderOptions, Then camelCase options are returned', () => {
    const normalized = normalizeProviderOptions({
      claude_terminal: {
        backend: 'tmux',
        timeout_ms: 900000,
        keep_session: false,
        transcript_poll_interval_ms: 500,
      },
    });

    expect(normalized).toEqual({
      claudeTerminal: {
        backend: 'tmux',
        timeoutMs: 900000,
        keepSession: false,
        transcriptPollIntervalMs: 500,
      },
    });
  });

  it('Given camelCase claudeTerminal options, When denormalizeProviderOptions, Then snake_case options are persisted', () => {
    const denormalized = denormalizeProviderOptions(asProviderOptions({
      claudeTerminal: {
        backend: 'tmux',
        timeoutMs: 900000,
        keepSession: false,
        transcriptPollIntervalMs: 500,
      },
    }));

    expect(denormalized).toEqual({
      claude_terminal: {
        backend: 'tmux',
        timeout_ms: 900000,
        keep_session: false,
        transcript_poll_interval_ms: 500,
      },
    });
  });

  it('Given claudeTerminal options in multiple layers, When mergeProviderOptions, Then later sources override only specified fields', () => {
    const merged = mergeProviderOptions(
      asProviderOptions({
        claudeTerminal: {
          backend: 'tmux',
          timeoutMs: 900000,
          keepSession: true,
          transcriptPollIntervalMs: 1000,
        },
      }),
      asProviderOptions({
        claudeTerminal: {
          timeoutMs: 300000,
          keepSession: false,
        },
      }),
    );

    expect(merged).toEqual({
      claudeTerminal: {
        backend: 'tmux',
        timeoutMs: 300000,
        keepSession: false,
        transcriptPollIntervalMs: 1000,
      },
    });
  });

  it('OpenCode guards は leaf 単位でマージし modelProfiles は map ごと置換する', () => {
    const merged = mergeProviderOptions(
      {
        opencode: {
          guards: {
            profile: 'standard',
            modelProfiles: { 'global/*': 'minimal', 'shared/*': 'standard' },
            callTimeoutMs: 120_000,
            eventLimit: 2048,
            textByteLimit: 1024,
          },
        },
      },
      {
        opencode: {
          guards: {
            modelProfiles: { 'step/*': 'minimal' },
            eventLimit: 8192,
            reasoningByteLimit: 4096,
          },
        },
      },
    );

    expect(merged?.opencode?.guards).toEqual({
      profile: 'standard',
      modelProfiles: { 'step/*': 'minimal' },
      callTimeoutMs: 120_000,
      eventLimit: 8192,
      textByteLimit: 1024,
      reasoningByteLimit: 4096,
    });
  });

  it('Given config, persona, and step claudeTerminal options, When resolving effective options, Then source precedence is preserved', () => {
    const resolved = resolveEffectiveProviderOptions(
      'project',
      undefined,
      asProviderOptions({
        claudeTerminal: {
          backend: 'tmux',
          timeoutMs: 900000,
          keepSession: true,
        },
      }),
      asProviderOptions({
        claudeTerminal: {
          keepSession: false,
        },
      }),
      asProviderOptions({
        claudeTerminal: {
          transcriptPollIntervalMs: 500,
        },
      }),
    );

    expect(resolved).toEqual({
      claudeTerminal: {
        backend: 'tmux',
        timeoutMs: 900000,
        keepSession: false,
        transcriptPollIntervalMs: 500,
      },
    });
  });

  it('Given takt_providers assistant uses claude-terminal, When raw config is built, Then provider id is preserved', () => {
    const raw = buildRawTaktProvidersOrThrow({
      assistant: {
        provider: 'claude-terminal',
        model: 'opus',
      },
    });

    expect(raw).toEqual({
      assistant: {
        provider: 'claude-terminal',
        model: 'opus',
      },
    });
  });
});
