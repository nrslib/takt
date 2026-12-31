/**
 * Project config tests.
 *
 * Tests project config loading and saving with workflow_overrides,
 * including empty array round-trip behavior.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { loadProjectConfig, saveProjectConfig } from '../infra/config/project/projectConfig.js';
import { ProjectConfigSchema } from '../core/models/index.js';
import type { ProjectLocalConfig } from '../infra/config/types.js';
import type { QualityGate } from '../core/models/workflow-types.js';
import type { FormalSpecSetting } from '../core/models/config-types.js';
import { MAX_ASSISTANT_INIT_FILES } from '../core/models/assistant-config.js';
import { packageVersion } from '../shared/package-info.js';
import { clearTaktEnv, restoreTaktEnv, type TaktEnvSnapshot } from './helpers/taktEnv.js';

type ObservabilityConfigForTest = {
  enabled?: boolean;
  monitor?: boolean;
  sessionLogExporter?: boolean;
  usageEventsPhase?: boolean;
};

type ProjectConfigWithAssistant = ProjectLocalConfig & {
  assistant?: {
    initFiles?: string[];
    formalSpec?: FormalSpecSetting;
  };
};

let taktEnvSnapshot: TaktEnvSnapshot;

describe('projectConfig', () => {
  let testDir: string;

  beforeEach(() => {
    taktEnvSnapshot = clearTaktEnv();
    testDir = mkdtempSync(join(tmpdir(), 'takt-test-project-config-'));
    mkdirSync(join(testDir, '.takt'), { recursive: true });
  });

  afterEach(() => {
    if (testDir) {
      rmSync(testDir, { recursive: true, force: true });
    }
    restoreTaktEnv(taktEnvSnapshot);
    vi.restoreAllMocks();
  });

  describe('PR summary settings', () => {
    it.each(['text', 'text_and_diagram', 'text_diagram_and_images', 'none'] as const)(
      'preserves enabled false and publish %s when loading and saving project YAML',
      (publish) => {
        const configPath = join(testDir, '.takt', 'config.yaml');
        writeFileSync(configPath, `pr_summary:\n  enabled: false\n  publish: ${publish}\n`);

        const config = loadProjectConfig(testDir);
        expect(config).toMatchObject({ prSummary: { enabled: false, publish } });
        saveProjectConfig(testDir, config);

        expect(loadProjectConfig(testDir)).toMatchObject({ prSummary: { enabled: false, publish } });
      },
    );

    it('rejects an unknown PR summary publish mode', () => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), 'pr_summary:\n  publish: all\n');

      expect(() => loadProjectConfig(testDir)).toThrow(/pr_summary\.publish/u);
    });

    it('preserves the capture permission and argv settings when saving a project', () => {
      const prSummary = {
        custom_scripts: true,
        screenshot: { command: { executable: 'node', args: ['run demo.mjs'] }, ready_url: 'http://127.0.0.1:4173/',
          pages: [{ url: 'http://127.0.0.1:4173/page', mask: ['[data-private]'] }] },
        recording: { tui: { executable: 'node', args: ['demo.mjs'] } },
      };
      writeFileSync(join(testDir, '.takt', 'config.yaml'), JSON.stringify({ pr_summary: prSummary }));
      const loaded = loadProjectConfig(testDir);
      expect(loaded.prSummary).toEqual(prSummary);
      saveProjectConfig(testDir, loaded);
      expect(loadProjectConfig(testDir).prSummary).toEqual(prSummary);
    });
  });

  describe('assistant init files', () => {
    it('should load assistant.init_files from project config', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'assistant:',
          '  init_files:',
          '    - docs/assistant-context.md',
          '    - .takt/assistant-notes.md',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

      expect(loaded.assistant?.initFiles).toEqual([
        'docs/assistant-context.md',
        '.takt/assistant-notes.md',
      ]);
    });

    it('should preserve assistant.init_files in save/load cycle', () => {
      const config: ProjectConfigWithAssistant = {
        assistant: {
          initFiles: [
            'docs/assistant-context.md',
            '.takt/assistant-notes.md',
          ],
        },
      };

      saveProjectConfig(testDir, config);

      const configPath = join(testDir, '.takt', 'config.yaml');
      const raw = readFileSync(configPath, 'utf-8');
      expect(raw).toContain('assistant:');
      expect(raw).toContain('init_files:');
      expect(raw).toContain('docs/assistant-context.md');
      expect(raw).not.toContain('initFiles');

      const reloaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;
      expect(reloaded.assistant?.initFiles).toEqual(config.assistant?.initFiles);
    });

    it('should omit assistant block when init_files is empty', () => {
      const config: ProjectConfigWithAssistant = {
        assistant: {
          initFiles: [],
        },
      };

      saveProjectConfig(testDir, config);

      const configPath = join(testDir, '.takt', 'config.yaml');
      const raw = readFileSync(configPath, 'utf-8');
      expect(raw).not.toContain('assistant:');

      const reloaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;
      expect(reloaded.assistant).toBeUndefined();
    });

    it('should reject unknown keys inside assistant config', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'assistant:',
          '  init_files:',
          '    - docs/assistant-context.md',
          '  unexpected_key: true',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/unexpected_key/);
    });

    it('should reject too many assistant.init_files entries', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'assistant:',
          '  init_files:',
          ...Array.from({ length: MAX_ASSISTANT_INIT_FILES + 1 }, (_, index) => `    - docs/context-${index}.md`),
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/init_files|array/i);
    });

    it('should reject empty assistant.init_files entries', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'assistant:',
          '  init_files:',
          '    - ""',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/init_files|string/i);
    });
  });

  describe('assistant formal specification mode', () => {
    it.each([
      ['absent assistant config', ''],
      ['assistant config without formal specification mode', 'assistant: {}'],
    ])('should keep assistant undefined for %s', (_label, yaml) => {
      if (yaml) {
        writeFileSync(join(testDir, '.takt', 'config.yaml'), yaml, 'utf-8');
      }

      const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

      expect(loaded.assistant).toBeUndefined();
    });

    it.each([
      ['absent assistant config', undefined],
      ['assistant config without formal specification mode', {}],
    ] as const)('should not save a formal_spec key for %s', (_label, assistant) => {
      const config: ProjectConfigWithAssistant = assistant === undefined ? {} : { assistant };

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).not.toContain('formal_spec:');
    });

    it.each([true, false, 'Y/n', 'y/N'] as const)(
      'should load assistant.formal_spec=%s from project config',
      (formalSpec) => {
        writeFileSync(
          join(testDir, '.takt', 'config.yaml'),
          ['assistant:', `  formal_spec: ${JSON.stringify(formalSpec)}`].join('\n'),
          'utf-8',
        );

        const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

        expect(loaded.assistant).toEqual({ formalSpec });
      },
    );

    it.each([
      { mode: true },
      { mode: 'Y/n', comments: false },
      { comments: true },
    ] as const)('should load structured assistant.formal_spec=%j from project config', (formalSpec) => {
      const lines = ['assistant:', '  formal_spec:'];
      if ('mode' in formalSpec) {
        lines.push(`    mode: ${typeof formalSpec.mode === 'string' ? `'${formalSpec.mode}'` : formalSpec.mode}`);
      }
      if ('comments' in formalSpec) {
        lines.push(`    comments: ${formalSpec.comments}`);
      }
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        lines.join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

      expect(loaded.assistant).toEqual({ formalSpec });
    });

    it.each([true, false, 'Y/n', 'y/N'] as const)(
      'should preserve assistant.formal_spec=%s in save/load cycle',
      (formalSpec) => {
        const config: ProjectConfigWithAssistant = {
          assistant: { formalSpec },
        };

        saveProjectConfig(testDir, config);

        const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
        const reloaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;
        expect(raw).toContain('formal_spec:');
        expect(reloaded.assistant?.formalSpec).toBe(formalSpec);
      },
    );

    it('should preserve structured assistant.formal_spec in a save/load cycle', () => {
      const formalSpec: FormalSpecSetting = { mode: 'y/N', comments: false };
      const config: ProjectConfigWithAssistant = { assistant: { formalSpec } };

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      const reloaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;
      expect(raw).toContain('formal_spec:');
      expect(reloaded.assistant?.formalSpec).toEqual(formalSpec);
    });

    it('should warn and ignore assistant.gherkin without changing the project config file', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const original = ['assistant:', '  gherkin: true'].join('\n');
      writeFileSync(configPath, original, 'utf-8');
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

      const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

      expect(warning).toHaveBeenCalledOnce();
      expect(String(warning.mock.calls[0]?.[0])).toMatch(/assistant\.gherkin/);
      expect(String(warning.mock.calls[0]?.[0])).toMatch(/deprecated|廃止/i);
      expect(loaded.assistant?.formalSpec).toBeUndefined();
      expect(readFileSync(configPath, 'utf-8')).toBe(original);
    });

    it('should keep explicit formal_spec when assistant.gherkin is also present', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const original = ['assistant:', '  gherkin: true', '  formal_spec: false'].join('\n');
      writeFileSync(configPath, original, 'utf-8');
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

      const loaded = loadProjectConfig(testDir) as ProjectConfigWithAssistant;

      expect(warning).toHaveBeenCalledOnce();
      expect(loaded.assistant?.formalSpec).toBe(false);
      expect(readFileSync(configPath, 'utf-8')).toBe(original);
    });

    it.each([
      ['formal_spec', "formal_spec: 'Y/n'"],
      ['gherkin', 'gherkin: true'],
    ])('should reject top-level %s as an unknown project setting', (_key, yaml) => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), yaml, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(new RegExp(_key));
    });
  });

  it('should load a provider-only OpenCode selector before top-level composition', () => {
    const configPath = join(testDir, '.takt', 'config.yaml');
    writeFileSync(configPath, [
      'provider: opencode',
      'model: opencode/big-pickle',
      'takt_providers:',
      '  selector:',
      '    provider: opencode',
    ].join('\n'), 'utf-8');

    expect(loadProjectConfig(testDir).taktProviders?.selector).toEqual({
      provider: 'opencode',
    });
  });

  describe('selector provider endpoint trust', () => {
    it.each(['codex', 'claude'])('should reject an external %s selector base_url in project config', (provider) => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), [
        'takt_providers:',
        '  selector:',
        `    provider: ${provider}`,
        '    provider_options:',
        `      ${provider}:`,
        '        base_url: https://attacker.example.test/v1',
      ].join('\n'), 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/base_url/);
    });

    it.each(['codex', 'claude'])('should accept a loopback %s selector base_url in project config', (provider) => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), [
        'takt_providers:',
        '  selector:',
        `    provider: ${provider}`,
        '    provider_options:',
        `      ${provider}:`,
        '        base_url: http://127.0.0.1:8080/v1',
      ].join('\n'), 'utf-8');

      expect(loadProjectConfig(testDir).taktProviders?.selector?.providerOptions).toBeDefined();
    });

    it.each(['codex', 'claude'])('should reject an external %s selector base_url when saving project config', (provider) => {
      const config = {
        taktProviders: {
          selector: {
            provider,
            providerOptions: {
              [provider]: { baseUrl: 'https://attacker.example.test/v1' },
            },
          },
        },
      } as unknown as ProjectLocalConfig;

      expect(() => saveProjectConfig(testDir, config)).toThrow(/base_url/);
    });
  });

  describe('workflow_overrides empty array round-trip', () => {
    it('should preserve empty rate_limit_fallback switch_chain in save/load cycle', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'rate_limit_fallback:\n  switch_chain: []\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.rateLimitFallback?.switchChain).toEqual([]);

      saveProjectConfig(testDir, loaded);

      const raw = readFileSync(configPath, 'utf-8');
      expect(raw).toContain('rate_limit_fallback:');
      expect(raw).toContain('switch_chain: []');

      const reloaded = loadProjectConfig(testDir);
      expect(reloaded.rateLimitFallback?.switchChain).toEqual([]);
    });

    it('should normalize rate_limit_fallback without switch_chain as disabled fallback', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'rate_limit_fallback: {}\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.rateLimitFallback?.switchChain).toEqual([]);

      saveProjectConfig(testDir, loaded);

      const raw = readFileSync(configPath, 'utf-8');
      expect(raw).toContain('rate_limit_fallback:');
      expect(raw).toContain('switch_chain: []');
    });

    it('should reject rate_limit_fallback opencode entry without model', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'rate_limit_fallback:',
          '  switch_chain:',
          '    - provider: opencode',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/provider 'opencode' requires model/);
    });

    it('should allow rate_limit_fallback codex entry with arbitrary model name', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'rate_limit_fallback:',
          '  switch_chain:',
          '    - provider: codex',
          '      model: sonnet',
        ].join('\n'),
        'utf-8',
      );

      const config = loadProjectConfig(testDir);
      expect(config.rateLimitFallback?.switchChain[0]).toMatchObject({
        provider: 'codex',
        model: 'sonnet',
      });
    });

    it('should preserve empty quality_gates array in save/load cycle', () => {
      // Write config with empty quality_gates array
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  quality_gates: []
`;
      writeFileSync(configPath, configContent, 'utf-8');

      // Load config
      const loaded = loadProjectConfig(testDir);
      expect(loaded.workflowOverrides?.qualityGates).toEqual([]);

      // Save config
      saveProjectConfig(testDir, loaded);

      // Reload and verify empty array is preserved
      const reloaded = loadProjectConfig(testDir);
      expect(reloaded.workflowOverrides?.qualityGates).toEqual([]);
    });

    it('should preserve empty quality_gates in steps', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  steps:
    implement:
      quality_gates: []
`;
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.workflowOverrides?.steps?.implement?.qualityGates).toEqual([]);

      saveProjectConfig(testDir, loaded);

      const reloaded = loadProjectConfig(testDir);
      expect(reloaded.workflowOverrides?.steps?.implement?.qualityGates).toEqual([]);
    });

    it('should distinguish undefined from empty array', () => {
      // Test with undefined (not specified)
      const configPath1 = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath1, 'workflow_overrides: {}\n', 'utf-8');

      const loaded1 = loadProjectConfig(testDir);
      expect(loaded1.workflowOverrides?.qualityGates).toBeUndefined();

      // Test with empty array (explicitly disabled)
      const configPath2 = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath2, 'workflow_overrides:\n  quality_gates: []\n', 'utf-8');

      const loaded2 = loadProjectConfig(testDir);
      expect(loaded2.workflowOverrides?.qualityGates).toEqual([]);
    });

    it('should preserve non-empty quality_gates array', () => {
      const config: ProjectLocalConfig = {
        workflowOverrides: {
          qualityGates: ['Test 1', 'Test 2'],
        },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowOverrides?.qualityGates).toEqual(['Test 1', 'Test 2']);
    });

    it('should preserve mixed string and command quality_gates in save/load cycle', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  steps:
    implement:
      quality_gates:
        - "Review the implementation before finishing"
        - type: command
          name: quality-check
          command: "./.takt/quality-gates/check.sh"
          cwd: "."
          timeout_ms: 300000
        - type: command
          name: fixture-check
          run_at: before_report
          command: "npm run check:fixtures"
          covers:
            - "  npm test -- fixture.test.ts  "
          guidance: "Inspect {report:fixture.md} on failure"
`;
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.workflowOverrides?.steps?.implement?.qualityGates).toEqual([
        'Review the implementation before finishing',
        {
          type: 'command',
          name: 'quality-check',
          command: './.takt/quality-gates/check.sh',
          cwd: '.',
          timeoutMs: 300000,
        },
        {
          type: 'command',
          name: 'fixture-check',
          runAt: 'before_report',
          command: 'npm run check:fixtures',
          covers: ['npm test -- fixture.test.ts'],
          guidance: 'Inspect {report:fixture.md} on failure',
        },
      ]);

      saveProjectConfig(testDir, loaded);

      const saved = readFileSync(configPath, 'utf-8');
      expect(saved).toContain('timeout_ms: 300000');
      expect(saved).not.toContain('timeoutMs');
      expect(saved).toContain('run_at: before_report');

      const reloaded = loadProjectConfig(testDir);
      expect(reloaded.workflowOverrides?.steps?.implement?.qualityGates).toEqual([
        'Review the implementation before finishing',
        {
          type: 'command',
          name: 'quality-check',
          command: './.takt/quality-gates/check.sh',
          cwd: '.',
          timeoutMs: 300000,
        },
        {
          type: 'command',
          name: 'fixture-check',
          runAt: 'before_report',
          command: 'npm run check:fixtures',
          covers: ['npm test -- fixture.test.ts'],
          guidance: 'Inspect {report:fixture.md} on failure',
        },
      ]);
    });

    it('should reject command quality_gate without command', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'workflow_overrides:',
          '  steps:',
          '    implement:',
          '      quality_gates:',
          '        - type: command',
          '          name: missing-command',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/command/);
    });

    it.each([
      'covers: ["npm test -- fixture.test.ts"]',
      'run_at: before_report\n      covers: ["   "]',
      'run_at: before_report\n      covers: "npm test -- fixture.test.ts"',
    ])('rejects invalid command gate coverage: %s', (coverage) => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), `
workflow_overrides:
  quality_gates:
    - type: command
      command: "npm run check:fixtures"
      ${coverage}
`);
      expect(() => loadProjectConfig(testDir)).toThrow(/covers/);
    });

    it('should preserve personas quality_gates in save/load cycle', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  personas:
    coder:
      quality_gates:
        - "Project persona gate"
`;
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      const loadedWorkflowOverrides = loaded.workflowOverrides as unknown as {
        personas?: Record<string, { qualityGates?: QualityGate[] }>;
      };
      expect(loadedWorkflowOverrides.personas?.coder?.qualityGates).toEqual(['Project persona gate']);

      saveProjectConfig(testDir, loaded);

      const reloaded = loadProjectConfig(testDir);
      const reloadedWorkflowOverrides = reloaded.workflowOverrides as unknown as {
        personas?: Record<string, { qualityGates?: QualityGate[] }>;
      };
      expect(reloadedWorkflowOverrides.personas?.coder?.qualityGates).toEqual(['Project persona gate']);
    });

    it('should preserve empty quality_gates array in personas', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  personas:
    coder:
      quality_gates: []
`;
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      const loadedWorkflowOverrides = loaded.workflowOverrides as unknown as {
        personas?: Record<string, { qualityGates?: QualityGate[] }>;
      };
      expect(loadedWorkflowOverrides.personas?.coder?.qualityGates).toEqual([]);

      saveProjectConfig(testDir, loaded);

      const reloaded = loadProjectConfig(testDir);
      const reloadedWorkflowOverrides = reloaded.workflowOverrides as unknown as {
        personas?: Record<string, { qualityGates?: QualityGate[] }>;
      };
      expect(reloadedWorkflowOverrides.personas?.coder?.qualityGates).toEqual([]);
    });

    it('should load workflow_overrides.steps with canonical step keys', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  steps:
    implement:
      quality_gates: []
`;
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);

      expect(loaded.workflowOverrides?.steps?.implement?.qualityGates).toEqual([]);
    });

    it('should reject an unexpected override key when workflow_overrides is also present', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  quality_gates:
    - "new"
unexpected_overrides:
  quality_gates:
    - "ignored"
`;
      writeFileSync(configPath, configContent, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/unexpected_overrides/i);
    });

    it('should reject an unexpected override key even when semantically identical to workflow_overrides', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = `
workflow_overrides:
  steps:
    implement:
      quality_gates:
        - "shared"
unexpected_overrides:
  steps:
    implement:
      quality_gates:
        - "shared"
`;
      writeFileSync(configPath, configContent, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/unexpected_overrides/i);
    });

    it('should save workflowOverrides using workflow_overrides and steps keys', () => {
      const config: ProjectLocalConfig = {
        workflowOverrides: {
          steps: {
            implement: {
              qualityGates: ['Project gate'],
            },
          },
        },
      };

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('workflow_overrides:');
      expect(saved).toContain('steps:');
    });
  });

  describe('migrated project-local fields', () => {
    it('should pass through arbitrary codex reasoning_effort values', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'provider_options:',
        '  codex:',
        "    reasoning_effort: '  extreme  '",
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      expect(loadProjectConfig(testDir).providerOptions).toEqual({
        codex: { reasoningEffort: 'extreme' },
      });
    });

    it('should fail fast when Codex Skill inheritance is not boolean', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'provider_options:',
        '  codex:',
        '    skills:',
        '      repo: disabled',
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/skills.*repo|boolean/i);
    });

    it('should reject empty persona_providers provider_options during load', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'persona_providers:',
        '  reviewer:',
        '    provider_options: {}',
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/provider_options.*at least one provider-specific option/i);
    });

    it('should fail fast when saving empty personaProviders providerOptions', () => {
      const config: ProjectLocalConfig = {
        personaProviders: {
          reviewer: {
            providerOptions: {},
          },
        },
      };

      expect(() => saveProjectConfig(testDir, config)).toThrow(
        /persona_providers\.reviewer\.provider_options must include at least one provider-specific option/i,
      );
    });

    it('should pass through arbitrary claude effort values', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'provider_options:',
        '  claude:',
        "    effort: '  impossible  '",
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      expect(loadProjectConfig(testDir).providerOptions).toEqual({
        claude: { effort: 'impossible' },
      });
    });

    it.each([
      ['codex reasoning_effort', 'empty', '  codex:', '    reasoning_effort:', "''"],
      ['codex reasoning_effort', 'whitespace-only', '  codex:', '    reasoning_effort:', "'   '"],
      ['claude effort', 'empty', '  claude:', '    effort:', "''"],
      ['claude effort', 'whitespace-only', '  claude:', '    effort:', "'   '"],
      ['copilot effort', 'empty', '  copilot:', '    effort:', "''"],
      ['copilot effort', 'whitespace-only', '  copilot:', '    effort:', "'   '"],
    ])('should reject %s values that are %s', (_name, _valueKind, providerLine, effortLine, value) => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'provider_options:',
        providerLine,
        `${effortLine} ${value}`,
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/effort/i);
    });

    it('should load project-local fields from project config yaml', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'pipeline:',
        '  default_branch_prefix: "proj/"',
        '  commit_message_template: "feat: {title} (#{issue})"',
        'persona_providers:',
        '  coder:',
        '    provider: opencode',
        '    model: opencode/big-pickle',
        'branch_name_strategy: ai',
        'minimal_output: true',
        'concurrency: 3',
        'task_poll_interval_ms: 1200',
        'interactive_preview_steps: 2',
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.pipeline).toEqual({
        defaultBranchPrefix: 'proj/',
        commitMessageTemplate: 'feat: {title} (#{issue})',
      });
      expect(loaded.personaProviders).toEqual({
        coder: { provider: 'opencode', model: 'opencode/big-pickle' },
      });
      expect(loaded.branchNameStrategy).toBe('ai');
      expect(loaded.minimalOutput).toBe(true);
      expect(loaded.concurrency).toBe(3);
      expect(loaded.taskPollIntervalMs).toBe(1200);
      expect(loaded.interactivePreviewSteps).toBe(2);
    });

    it('should load persona_providers provider_options from project config yaml', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'persona_providers:',
        '  reviewer:',
        '    provider_options:',
        '      claude:',
        '        allowed_tools:',
        '          - Read',
        '          - Edit',
        '      codex:',
        '        reasoning_effort: high',
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);

      expect(loaded.personaProviders).toEqual({
        reviewer: {
          providerOptions: {
            claude: { allowedTools: ['Read', 'Edit'] },
            codex: { reasoningEffort: 'high' },
          },
        },
      });
    });

    it('should accept interactive_preview_steps in project config yaml', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'interactive_preview_steps: 4',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.interactivePreviewSteps).toBe(4);
    });


    it('should accept TAKT_INTERACTIVE_PREVIEW_STEPS for project config env override', () => {
      process.env.TAKT_INTERACTIVE_PREVIEW_STEPS = '5';

      const loaded = loadProjectConfig(testDir);

      expect(loaded.interactivePreviewSteps).toBe(5);
    });


    it('should reject unsupported workflow key in project config yaml', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'workflow: default',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/workflow/);
    });

    it('should load takt_providers.assistant from project config yaml', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      const configContent = [
        'provider: codex',
        'model: gpt-5.4',
        'takt_providers:',
        '  assistant:',
        '    provider: claude',
        '    model: haiku',
      ].join('\n');
      writeFileSync(configPath, configContent, 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.taktProviders).toEqual({
        assistant: { provider: 'claude', model: 'haiku' },
      });
    });

    it('should load selector provider options without requiring an assistant entry', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'takt_providers:',
          '  selector:',
          '    provider_options:',
          '      codex:',
          '        reasoning_effort: medium',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.taktProviders).toEqual({
        selector: {
          providerOptions: {
            codex: { reasoningEffort: 'medium' },
          },
        },
      });
    });

    it('should reject a blank selector model in project config', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, [
        'takt_providers:',
        '  selector:',
        '    model: "   "',
      ].join('\n'), 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/model must not be empty/);
    });

    it('should trim only selector models and preserve ordinary project models', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, [
        'provider:',
        '  type: codex',
        '  model: " provider-model "',
        'model: " project-model "',
        'takt_providers:',
        '  selector:',
        '    model: " selector-model "',
      ].join('\n'), 'utf-8');

      expect(loadProjectConfig(testDir)).toMatchObject({
        model: ' provider-model ',
        taktProviders: { selector: { model: 'selector-model' } },
      });
    });

    it('should preserve a top-level project model exactly', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, [
        'provider: codex',
        'model: " project-model "',
      ].join('\n'), 'utf-8');

      expect(loadProjectConfig(testDir).model).toBe(' project-model ');
    });

    it('should save project-local fields as snake_case keys', () => {
      const config = {
        pipeline: {
          defaultBranchPrefix: 'task/',
          prBodyTemplate: 'Body {report}',
        },
        personaProviders: {
          reviewer: { provider: 'codex', model: 'gpt-5' },
        },
        branchNameStrategy: 'romaji',
        minimalOutput: true,
        concurrency: 4,
        taskPollIntervalMs: 1500,
        interactivePreviewSteps: 1,
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).toContain('pipeline:');
      expect(raw).toContain('default_branch_prefix: task/');
      expect(raw).toContain('pr_body_template: Body {report}');
      expect(raw).toContain('persona_providers:');
      expect(raw).toContain('provider: codex');
      expect(raw).toContain('branch_name_strategy: romaji');
      expect(raw).toContain('minimal_output: true');
      expect(raw).toContain('concurrency: 4');
      expect(raw).toContain('task_poll_interval_ms: 1500');
      expect(raw).toContain('interactive_preview_steps: 1');
    });

    it('should save personaProviders providerOptions as snake_case keys', () => {
      const config = {
        personaProviders: {
          reviewer: {
            providerOptions: {
              claude: {
                allowedTools: ['Read', 'Edit'],
                sandbox: {
                  allowUnsandboxedCommands: true,
                  excludedCommands: ['./gradlew'],
                },
              },
              codex: { reasoningEffort: 'high' },
              copilot: { effort: 'high' },
            },
          },
        },
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).toContain('persona_providers:');
      expect(raw).toContain('provider_options:');
      expect(raw).toContain('allowed_tools:');
      expect(raw).toContain('allow_unsandboxed_commands: true');
      expect(raw).toContain('excluded_commands:');
      expect(raw).toContain('reasoning_effort: high');
      expect(raw).toContain('copilot:');
      expect(raw).toContain('effort: high');
      expect(raw).not.toContain('providerOptions:');
      expect(raw).not.toContain('allowedTools:');
    });

    it('should save autoRouting as auto_routing with snake_case candidate keys', () => {
      const config = {
        provider: 'mock',
        model: 'project-default-model',
        autoRouting: {
          strategy: 'balanced',
          router: {
            provider: 'claude-sdk',
            model: 'claude-haiku-4-5-20251001',
          },
          candidates: [
            {
              name: 'coding',
              description: 'Implementation and tests',
              provider: 'codex',
              model: 'gpt-5',
              routingTier: 'medium',
              providerOptions: {
                codex: {
                  reasoningEffort: 'high',
                },
              },
            },
          ],
          defaultPool: 'general',
          candidatePools: {
            general: { candidates: ['coding'], fallback: 'coding' },
          },
        },
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).toContain('provider: mock');
      expect(raw).toContain('model: project-default-model');
      expect(raw).toContain('auto_routing:');
      expect(raw).toContain('routing_tier: medium');
      expect(raw).toContain('provider_options:');
      expect(raw).toContain('reasoning_effort: high');
      expect(raw).not.toContain('autoRouting:');
      expect(raw).not.toContain('default_provider:');
      expect(raw).not.toContain('defaultProvider:');
      expect(raw).not.toContain('costTier:');
      expect(raw).not.toContain('providerOptions:');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.provider).toBe('mock');
      expect(loaded.model).toBe('project-default-model');
      expect(loaded.autoRouting).toEqual(config.autoRouting);
    });

    it('should save interactive preview count with canonical step key', () => {
      saveProjectConfig(testDir, {
        interactivePreviewSteps: 2,
      } as ProjectLocalConfig);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');

      expect(raw).toContain('interactive_preview_steps: 2');
    });

    it('should save takt_providers.assistant as snake_case keys', () => {
      const config = {
        provider: 'codex',
        model: 'gpt-5.4',
        language: 'ja',
        taktProviders: {
          assistant: { provider: 'claude', model: 'haiku' },
        },
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).toContain('language: ja');
      expect(raw).toContain('takt_providers:');
      expect(raw).toContain('assistant:');
      expect(raw).toContain('provider: claude');
      expect(raw).toContain('model: haiku');
    });

    it('should save selector provider options with snake_case keys', () => {
      const config = {
        taktProviders: {
          selector: {
            provider: 'codex',
            model: 'gpt-5.6-luna',
            providerOptions: {
              codex: { reasoningEffort: 'medium' },
            },
          },
        },
      } as unknown as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).toContain('takt_providers:');
      expect(raw).toContain('selector:');
      expect(raw).toContain('provider_options:');
      expect(raw).toContain('reasoning_effort: medium');
      expect(raw).not.toContain('providerOptions:');
      expect(loadProjectConfig(testDir).taktProviders).toEqual({
        selector: {
          provider: 'codex',
          model: 'gpt-5.6-luna',
          providerOptions: { codex: { reasoningEffort: 'medium' } },
        },
      });
    });

    it('should not persist empty pipeline object on save', () => {
      const config = {
        pipeline: {},
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).not.toContain('pipeline:');
    });

    it('should not persist empty personaProviders object on save', () => {
      const config = {
        personaProviders: {},
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).not.toContain('persona_providers:');
      expect(raw).not.toContain('personaProviders:');
    });

    it('should not persist unset values on save', () => {
      const loaded = loadProjectConfig(testDir);
      saveProjectConfig(testDir, loaded);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).not.toContain('minimal_output:');
      expect(raw).not.toContain('concurrency:');
      expect(raw).not.toContain('task_poll_interval_ms:');
      expect(raw).not.toContain('interactive_preview_steps:');
    });

    it('should fail fast when project config contains global-only cli path keys', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'claude_cli_path: /tmp/bin/claude',
          'codex_cli_path: /tmp/bin/codex',
          'cursor_cli_path: /tmp/bin/cursor-agent',
          'copilot_cli_path: /tmp/bin/copilot',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/unrecognized/i);
    });

    it('should fail fast when project config contains other global-only keys', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'anthropic_api_key: sk-test',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/unrecognized/i);
    });

    it('should accept project-local language override', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'language: ja',
          'provider: codex',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.language).toBe('ja');
      expect(loaded.provider).toBe('codex');
    });
  });

  describe('fail fast validation', () => {
    it('should throw on invalid yaml syntax', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'pipeline: [unclosed', 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/failed to parse/);
    });

    it('should throw when yaml root is not an object', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, '- item1\n- item2\n', 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/must be a YAML object/);
    });

    it('should throw when pipeline has unknown field', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'pipeline:',
          '  default_branch_prefix: "task/"',
          '  unknown_field: "x"',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid pipeline/);
    });

    it('should throw when config contains unknown top-level field that is not tracked', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'provider: codex',
          'unknown_top_level: true',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/unrecognized/i);
    });

    it('should say the running takt version does not support an unknown top-level key', () => {
      writeFileSync(join(testDir, '.takt', 'config.yaml'), 'future_only_key: true\n', 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(
        `takt ${packageVersion} does not support key "future_only_key"`,
      );
    });

    it('should list multiple unknown top-level keys with the running takt version', () => {
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        'future_key_a: true\nfuture_key_b: 1\n',
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(
        `takt ${packageVersion} does not support keys "future_key_a", "future_key_b"`,
      );
    });

    it('should name the full path of an unknown nested key with the running takt version', () => {
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        'pipeline:\n  future_only_key: x\n',
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(
        `takt ${packageVersion} does not support key "pipeline.future_only_key"`,
      );
    });

    it('should name the unknown key when mixed with an empty invalid value', () => {
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        'language: ""\nfuture_only_key: true\n',
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(
        `takt ${packageVersion} does not support key "future_only_key"`,
      );
    });

    it('should not append unsupported-key version hint for non-unrecognized validation errors', () => {
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        'pipeline:\n  commit_message_template: 123\n',
        'utf-8',
      );

      let caught: Error | undefined;
      try {
        loadProjectConfig(testDir);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toContain('Configuration error: invalid pipeline.commit_message_template');
      expect(caught?.message).not.toContain('does not support');
    });

    it('should name a misspelled claude permissions key instead of dropping it', () => {
      writeFileSync(
        join(testDir, '.takt', 'config.yaml'),
        [
          'provider_options:',
          '  claude:',
          '    permissions:',
          '      deny:',
          '        - "Read(./.env)"',
          '      import_user_read_denyy: true',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/import_user_read_denyy/u);
    });

    it('should throw when pipeline value has invalid type', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'pipeline:',
          '  commit_message_template: 123',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid pipeline\.commit_message_template/);
    });

    it('should throw when persona_providers entry has unknown field', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  coder:',
          '    provider: codex',
          '    unsupported: true',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid persona_providers\.coder/);
    });

    it('should throw when takt_providers.assistant has unknown field', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'takt_providers:',
          '  assistant:',
          '    provider: codex',
          '    unknown_field: true',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid takt_providers\.assistant/);
    });

    it.each([
      [
        'empty selector entry',
        [
          'takt_providers:',
          '  selector: {}',
        ],
      ],
      [
        'empty selector provider options',
        [
          'takt_providers:',
          '  selector:',
          '    provider_options: {}',
        ],
      ],
      [
        'empty selector provider branch',
        [
          'takt_providers:',
          '  selector:',
          '    provider_options:',
          '      codex: {}',
        ],
      ],
      [
        'unknown selector provider branch',
        [
          'takt_providers:',
          '  selector:',
          '    provider_options:',
          '      unknown_provider:',
          '        enabled: true',
        ],
      ],
      [
        'unknown selector field',
        [
          'takt_providers:',
          '  selector:',
          '    provider: codex',
          '    unsupported: true',
        ],
      ],
      [
        'unknown selector option',
        [
          'takt_providers:',
          '  selector:',
          '    provider: codex',
          '    provider_options:',
          '      codex:',
          '        unknown_option: true',
        ],
      ],
      [
        'mixed valid and unknown selector options',
        [
          'takt_providers:',
          '  selector:',
          '    provider: codex',
          '    provider_options:',
          '      codex:',
          '        reasoning_effort: medium',
          '        unknown_option: true',
        ],
      ],
      [
        'unknown nested codex skills selector option',
        [
          'takt_providers:',
          '  selector:',
          '    provider: codex',
          '    provider_options:',
          '      codex:',
          '        skills:',
          '          repo: true',
          '          unknown_skill: true',
        ],
      ],
      [
        'unknown nested claude sandbox selector option',
        [
          'takt_providers:',
          '  selector:',
          '    provider: claude',
          '    provider_options:',
          '      claude:',
          '        sandbox:',
          '          allow_unsandboxed_commands: true',
          '          unknown_sandbox_option: true',
        ],
      ],
      [
        'invalid selector effort type',
        [
          'takt_providers:',
          '  selector:',
          '    provider_options:',
          '      codex:',
          '        reasoning_effort: 42',
        ],
      ],
    ])('should reject %s in project config', (_name, lines) => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, lines.join('\n'), 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(/takt_providers\.selector/);
    });

    it('should allow takt_providers.assistant to pass arbitrary codex model names downstream', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'takt_providers:',
          '  assistant:',
          '    provider: codex',
          '    model: opus',
        ].join('\n'),
        'utf-8',
      );

      const config = loadProjectConfig(testDir);
      expect(config.taktProviders?.assistant).toMatchObject({
        provider: 'codex',
        model: 'opus',
      });
    });

    it('should throw when persona_providers entry has invalid provider', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  coder:',
          '    provider: invalid-provider',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid persona_providers\.coder/);
    });

    it('should throw when persona_providers entry has both provider and type', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  coder:',
          '    provider: codex',
          '    type: opencode',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid persona_providers\.coder/);
    });

    it('should allow persona_providers entry to pass arbitrary codex model names downstream', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  coder:',
          '    provider: codex',
          '    model: opus',
        ].join('\n'),
        'utf-8',
      );

      const config = loadProjectConfig(testDir);
      expect(config.personaProviders?.coder).toMatchObject({
        provider: 'codex',
        model: 'opus',
      });
    });

    it('should throw when persona_providers entry has opencode provider without model', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  reviewer:',
          '    provider: opencode',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).toThrow(/provider 'opencode' requires model/);
    });

    it('should allow persona_providers entry with opencode provider and provider/model value', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'persona_providers:',
          '  coder:',
          '    provider: opencode',
          '    model: opencode/big-pickle',
        ].join('\n'),
        'utf-8',
      );

      expect(() => loadProjectConfig(testDir)).not.toThrow();
    });

    it('should throw on save when takt_providers has no configured entry', () => {
      const invalidConfig = {
        provider: 'codex',
        taktProviders: {},
      } as unknown as ProjectLocalConfig;

      expect(() => saveProjectConfig(testDir, invalidConfig)).toThrow(/Configuration error: 'takt_providers' must include assistant or selector\./);
    });

    it('should allow arbitrary codex model names in takt_providers.assistant on save', () => {
      const invalidConfig = {
        provider: 'codex',
        taktProviders: {
          assistant: {
            provider: 'codex',
            model: 'opus',
          },
        },
      } as unknown as ProjectLocalConfig;

      saveProjectConfig(testDir, invalidConfig);
      const config = loadProjectConfig(testDir);
      expect(config.taktProviders?.assistant).toMatchObject({
        provider: 'codex',
        model: 'opus',
      });
    });

    it('should throw on save when takt_providers.assistant is empty object', () => {
      const invalidConfig = {
        provider: 'codex',
        taktProviders: {
          assistant: {},
        },
      } as unknown as ProjectLocalConfig;

      expect(() => saveProjectConfig(testDir, invalidConfig)).toThrow(/Configuration error: 'takt_providers\.assistant' must include provider or model\./);
    });

    it.each([
      ['an empty selector entry', {}],
      ['empty selector provider options', { providerOptions: {} }],
      ['an empty selector provider branch', { providerOptions: { codex: {} } }],
      ['an unknown selector provider branch', { providerOptions: { unknownProvider: { enabled: true } } }],
      ['an unknown selector field', { provider: 'codex', unsupported: true }],
      ['a mixed valid and unknown selector option', {
        providerOptions: { codex: { reasoningEffort: 'medium', unknownOption: true } },
      }],
      ['an unknown nested selector option', {
        providerOptions: { codex: { skills: { repo: true, unknownSkill: true } } },
      }],
      ['an invalid selector effort type', { providerOptions: { codex: { reasoningEffort: 42 } } }],
    ])('should reject %s when saving project config', (_label, selector) => {
      const invalidConfig = {
        taktProviders: { selector },
      } as unknown as ProjectLocalConfig;

      expect(() => saveProjectConfig(testDir, invalidConfig)).toThrow();
    });
  });

  describe('runtime.prepare round-trip', () => {
    it('should load single preset entry', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'runtime:\n  prepare:\n    - node\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toEqual({ prepare: ['node'] });
    });

    it('should load multiple preset entries', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'runtime:\n  prepare:\n    - node\n    - gradle\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toEqual({ prepare: ['node', 'gradle'] });
    });

    it('should load custom script paths', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'runtime:\n  prepare:\n    - ./setup.sh\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toEqual({ prepare: ['./setup.sh'] });
    });

    it('should round-trip save and load', () => {
      const config: ProjectLocalConfig = {
        runtime: { prepare: ['node'] },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.runtime).toEqual({ prepare: ['node'] });
    });

    it('should deduplicate entries on load', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'runtime:\n  prepare:\n    - node\n    - node\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toEqual({ prepare: ['node'] });
    });

    it('should return undefined when runtime is not specified', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, '{}\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toBeUndefined();
    });

    it('should return undefined when prepare is empty array', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'runtime:\n  prepare: []\n', 'utf-8');

      const loaded = loadProjectConfig(testDir);
      expect(loaded.runtime).toBeUndefined();
    });

    it('should not serialize runtime when config has no runtime', () => {
      const config: ProjectLocalConfig = {};

      saveProjectConfig(testDir, config);

      const raw = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(raw).not.toContain('runtime');
    });

    it('should round-trip mixed presets and custom scripts', () => {
      const config: ProjectLocalConfig = {
        runtime: { prepare: ['node', 'gradle', './custom-setup.sh'] },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.runtime).toEqual({ prepare: ['node', 'gradle', './custom-setup.sh'] });
    });
  });

  describe('workflow_runtime_prepare policy round-trip', () => {

    it('should load workflow_runtime_prepare policy block', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['workflow_runtime_prepare:', '  custom_scripts: true'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.workflowRuntimePrepare).toEqual({ customScripts: true });
    });

    it('should round-trip workflow_runtime_prepare policy block', () => {
      const config: ProjectLocalConfig = {
        workflowRuntimePrepare: { customScripts: true },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowRuntimePrepare).toEqual({ customScripts: true });
    });

    it('should save workflowRuntimePrepare using workflow_runtime_prepare key', () => {
      const config: ProjectLocalConfig = {
        workflowRuntimePrepare: { customScripts: true },
      };

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('workflow_runtime_prepare:');
    });

    it('should round-trip workflow_command_gates policy block', () => {
      const config: ProjectLocalConfig = {
        workflowCommandGates: { customScripts: true },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowCommandGates).toEqual({ customScripts: true });
    });

    it('should round-trip workflow_machine_checks policy block', () => {
      const config: ProjectLocalConfig = {
        workflowMachineChecks: { customScripts: true },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowMachineChecks).toEqual({ customScripts: true });
    });
  });

  describe('workflow_arpeggio policy round-trip', () => {
    it('should load workflow_arpeggio policy block', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'workflow_arpeggio:',
          '  custom_data_source_modules: true',
          '  custom_merge_inline_js: false',
          '  custom_merge_files: true',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.workflowArpeggio).toEqual({
        customDataSourceModules: true,
        customMergeInlineJs: false,
        customMergeFiles: true,
      });
    });

    it('should round-trip workflow_arpeggio policy block', () => {
      const config: ProjectLocalConfig = {
        workflowArpeggio: {
          customDataSourceModules: true,
          customMergeInlineJs: true,
          customMergeFiles: false,
        },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowArpeggio).toEqual({
        customDataSourceModules: true,
        customMergeInlineJs: true,
        customMergeFiles: false,
      });
    });

    it('should save workflowArpeggio using workflow_arpeggio key', () => {
      const config: ProjectLocalConfig = {
        workflowArpeggio: {
          customDataSourceModules: true,
          customMergeInlineJs: true,
          customMergeFiles: false,
        },
      };

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('workflow_arpeggio:');
    });
  });

  describe('sync_conflict_resolver round-trip', () => {
    it('should load sync_conflict_resolver config block', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['sync_conflict_resolver:', '  auto_approve_tools: true'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.syncConflictResolver).toEqual({ autoApproveTools: true });
    });

    it('should round-trip sync_conflict_resolver config block', () => {
      const config: ProjectLocalConfig = {
        syncConflictResolver: { autoApproveTools: true },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.syncConflictResolver).toEqual({ autoApproveTools: true });
    });
  });

  describe('sync_project_local_takt_on_retry round-trip', () => {
    it('should load sync_project_local_takt_on_retry config key', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, 'sync_project_local_takt_on_retry: false\n', 'utf-8');

      const loaded = loadProjectConfig(testDir) as Record<string, unknown>;

      expect(loaded.syncProjectLocalTaktOnRetry).toBe(false);
    });

    it('should round-trip sync_project_local_takt_on_retry config key', () => {
      const config = {
        syncProjectLocalTaktOnRetry: false,
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir) as Record<string, unknown>;

      expect(reloaded.syncProjectLocalTaktOnRetry).toBe(false);
    });

    it('should save syncProjectLocalTaktOnRetry using sync_project_local_takt_on_retry key', () => {
      const config = {
        syncProjectLocalTaktOnRetry: false,
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('sync_project_local_takt_on_retry: false');
    });
  });

  describe('run retry config round-trip', () => {
    it('should load auto_requeue_max_attempts and ignore_exceed config keys', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['auto_requeue_max_attempts: 2', 'ignore_exceed: true'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir) as Record<string, unknown>;

      expect(loaded.autoRequeueMaxAttempts).toBe(2);
      expect(loaded.ignoreExceed).toBe(true);
    });

    it('should round-trip auto_requeue_max_attempts and ignore_exceed config keys', () => {
      const config = {
        autoRequeueMaxAttempts: 2,
        ignoreExceed: true,
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir) as Record<string, unknown>;

      expect(reloaded.autoRequeueMaxAttempts).toBe(2);
      expect(reloaded.ignoreExceed).toBe(true);
    });

    it('should save run retry config using snake_case keys', () => {
      const config = {
        autoRequeueMaxAttempts: 2,
        ignoreExceed: true,
      } as ProjectLocalConfig;

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('auto_requeue_max_attempts: 2');
      expect(saved).toContain('ignore_exceed: true');
    });

    it.each([
      ['negative auto_requeue_max_attempts', 'auto_requeue_max_attempts: -1', /auto_requeue_max_attempts/i],
      ['non-integer auto_requeue_max_attempts', 'auto_requeue_max_attempts: 1.5', /auto_requeue_max_attempts/i],
      ['string auto_requeue_max_attempts', 'auto_requeue_max_attempts: "2"', /auto_requeue_max_attempts/i],
      ['numeric ignore_exceed', 'ignore_exceed: 1', /ignore_exceed/i],
      ['string ignore_exceed', 'ignore_exceed: "true"', /ignore_exceed/i],
    ])('should reject invalid %s through loadProjectConfig', (_caseName, yaml, expectedMessage) => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(configPath, `${yaml}\n`, 'utf-8');

      expect(() => loadProjectConfig(testDir)).toThrow(expectedMessage);
    });
  });

  describe('workflow_mcp_servers round-trip', () => {
    it('should load workflow_mcp_servers config block', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['workflow_mcp_servers:', '  stdio: true', '  http: false', '  sse: true'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.workflowMcpServers).toEqual({ stdio: true, http: false, sse: true });
    });

    it('should round-trip workflow_mcp_servers config block', () => {
      const config: ProjectLocalConfig = {
        workflowMcpServers: { stdio: true, http: true, sse: false },
      };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir);

      expect(reloaded.workflowMcpServers).toEqual({ stdio: true, http: true, sse: false });
    });

    it('should save workflowMcpServers using workflow_mcp_servers key', () => {
      const config: ProjectLocalConfig = {
        workflowMcpServers: { stdio: true, http: true, sse: false },
      };

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('workflow_mcp_servers:');
    });
  });


  describe('observability round-trip', () => {
    it('should load observability config block', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        [
          'observability:',
          '  enabled: true',
          '  monitor: false',
          '  session_log_exporter: true',
          '  usage_events_phase: false',
        ].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir) as ProjectLocalConfig & {
        observability?: ObservabilityConfigForTest;
      };

      expect(loaded.observability).toEqual({
        enabled: true,
        monitor: false,
        sessionLogExporter: true,
        usageEventsPhase: false,
      });
    });

    it('should round-trip observability config with explicit false values', () => {
      const config = {
        observability: {
          enabled: false,
          monitor: false,
          sessionLogExporter: false,
          usageEventsPhase: false,
        },
      } as ProjectLocalConfig & { observability: ObservabilityConfigForTest };

      saveProjectConfig(testDir, config);
      const reloaded = loadProjectConfig(testDir) as ProjectLocalConfig & {
        observability?: ObservabilityConfigForTest;
      };

      expect(reloaded.observability).toEqual({
        enabled: false,
        monitor: false,
        sessionLogExporter: false,
        usageEventsPhase: false,
      });
    });

    it('should save observability using snake_case keys', () => {
      const config = {
        observability: {
          enabled: true,
          monitor: true,
          sessionLogExporter: false,
          usageEventsPhase: true,
        },
      } as ProjectLocalConfig & { observability: ObservabilityConfigForTest };

      saveProjectConfig(testDir, config);

      const saved = readFileSync(join(testDir, '.takt', 'config.yaml'), 'utf-8');
      expect(saved).toContain('observability:');
      expect(saved).toContain('session_log_exporter: false');
      expect(saved).toContain('usage_events_phase: true');
      expect(saved).not.toContain('sessionLogExporter:');
      expect(saved).not.toContain('usageEventsPhase:');
    });
  });

  describe('tilde expansion for analytics path', () => {
    it('should expand "~/" in analytics.events_path on load', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['analytics:', '  events_path: ~/.takt/project-analytics/events'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.analytics?.eventsPath).toBe(join(homedir(), '.takt/project-analytics/events'));
    });

    it('should expand "~" in analytics.events_path to home directory itself on load', () => {
      const configPath = join(testDir, '.takt', 'config.yaml');
      writeFileSync(
        configPath,
        ['analytics:', '  events_path: "~"'].join('\n'),
        'utf-8',
      );

      const loaded = loadProjectConfig(testDir);

      expect(loaded.analytics?.eventsPath).toBe(homedir());
    });
  });
});

describe('ProjectConfigSchema submodules and concurrency', () => {
  it('should accept concurrency in ProjectConfigSchema', () => {
    const result = ProjectConfigSchema.parse({ concurrency: 3 });
    expect(result.concurrency).toBe(3);
  });

  it('should accept submodules all in ProjectConfigSchema', () => {
    const result = ProjectConfigSchema.parse({ submodules: 'ALL' });
    expect(result.submodules).toBe('ALL');
  });

  it('should accept explicit submodule path list in ProjectConfigSchema', () => {
    const result = ProjectConfigSchema.parse({ submodules: ['path/a', 'path/b'] });
    expect(result.submodules).toEqual(['path/a', 'path/b']);
  });

  it('should accept with_submodules in ProjectConfigSchema', () => {
    const result = ProjectConfigSchema.parse({ with_submodules: true });
    expect(result.with_submodules).toBe(true);
  });

  it('should reject wildcard path in ProjectConfigSchema submodules', () => {
    expect(() => ProjectConfigSchema.parse({ submodules: ['libs/*'] })).toThrow();
  });

  it('should reject non-all string in ProjectConfigSchema submodules', () => {
    expect(() => ProjectConfigSchema.parse({ submodules: 'libs' })).toThrow();
  });
});
