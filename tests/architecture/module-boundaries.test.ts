import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { MODULE_NAMES } from '../../src/shared/index.js';

interface ImportEdge {
  readonly fromFile: string;
  readonly toFile: string;
}

interface DependencyRule {
  readonly name: string;
  readonly severity?: string;
  readonly from: {
    readonly path?: string;
    readonly circular?: boolean;
  };
  readonly to: {
    readonly path?: string;
    readonly circular?: boolean;
    readonly couldNotResolve?: boolean;
  };
}

interface DependencyCruiserConfig {
  readonly forbidden: readonly DependencyRule[];
}

interface RuleSample {
  readonly rule: string;
  readonly from: string;
  readonly to: string;
  readonly forbidden: boolean;
}

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_ROOT = resolve(PROJECT_ROOT, 'src');
const MODULES_ROOT = resolve(SRC_ROOT, 'modules');

const BOUNDARY_RULE_NAMES = [
  'tenant-does-not-import-other-modules',
  'billing-uses-only-tenant-public-api',
  'billing-does-not-import-other-modules',
  'discovery-does-not-import-other-modules',
  'discovery-uses-only-tenant-public-api',
  'ai-engine-uses-only-public-facades',
  'ai-engine-does-not-import-other-modules',
  'outreach-uses-only-public-facades',
  'outreach-does-not-import-other-modules',
  'crm-uses-only-public-facades',
  'crm-does-not-import-other-modules',
  'modules-use-injected-adapters-not-composition-root',
  'modules-do-not-read-global-config',
  'shared-kernel-has-no-upward-dependencies',
  'composition-root-uses-only-public-module-api',
  'no-circular-dependencies',
  'no-unresolved-modules',
] as const;

/**
 * Samples pin the behaviour of the regular expressions in
 * `.dependency-cruiser.cjs`: a rule that stops matching violations (or stops
 * allowing the tenant facade) fails here even though depcruise itself would
 * only report "no violations".
 */
const RULE_SAMPLES: readonly RuleSample[] = [
  {
    rule: 'billing-uses-only-tenant-public-api',
    from: 'src/modules/billing/billing.module.ts',
    to: 'src/modules/tenant/domain/tenant.ts',
    forbidden: true,
  },
  {
    rule: 'billing-uses-only-tenant-public-api',
    from: 'src/modules/billing/billing.module.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: false,
  },
  {
    rule: 'discovery-uses-only-tenant-public-api',
    from: 'src/modules/discovery/application/discovery-service.ts',
    to: 'src/modules/tenant/domain/tenant.ts',
    forbidden: true,
  },
  {
    rule: 'discovery-uses-only-tenant-public-api',
    from: 'src/modules/discovery/application/discovery-service.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: false,
  },
  {
    rule: 'billing-does-not-import-other-modules',
    from: 'src/modules/billing/billing.module.ts',
    to: 'src/modules/discovery/index.ts',
    forbidden: true,
  },
  {
    rule: 'discovery-does-not-import-other-modules',
    from: 'src/modules/discovery/discovery.module.ts',
    to: 'src/modules/billing/index.ts',
    forbidden: true,
  },
  {
    rule: 'ai-engine-uses-only-public-facades',
    from: 'src/modules/ai-engine/application/tenant-guard.ts',
    to: 'src/modules/tenant/domain/tenant.ts',
    forbidden: true,
  },
  {
    rule: 'ai-engine-uses-only-public-facades',
    from: 'src/modules/ai-engine/application/tenant-guard.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: false,
  },
  {
    rule: 'ai-engine-uses-only-public-facades',
    from: 'src/modules/ai-engine/infrastructure/discovery-lead-directory.ts',
    to: 'src/modules/discovery/domain/lead.ts',
    forbidden: true,
  },
  {
    rule: 'ai-engine-uses-only-public-facades',
    from: 'src/modules/ai-engine/infrastructure/discovery-lead-directory.ts',
    to: 'src/modules/discovery/index.ts',
    forbidden: false,
  },
  {
    rule: 'ai-engine-does-not-import-other-modules',
    from: 'src/modules/ai-engine/ai-engine.module.ts',
    to: 'src/modules/billing/index.ts',
    forbidden: true,
  },
  {
    rule: 'outreach-uses-only-public-facades',
    from: 'src/modules/outreach/infrastructure/discovery-lead-directory.ts',
    to: 'src/modules/discovery/domain/lead.ts',
    forbidden: true,
  },
  {
    rule: 'outreach-uses-only-public-facades',
    from: 'src/modules/outreach/infrastructure/discovery-lead-directory.ts',
    to: 'src/modules/discovery/index.ts',
    forbidden: false,
  },
  {
    rule: 'outreach-uses-only-public-facades',
    from: 'src/modules/outreach/application/tenant-guard.ts',
    to: 'src/modules/tenant/domain/tenant.ts',
    forbidden: true,
  },
  {
    rule: 'outreach-uses-only-public-facades',
    from: 'src/modules/outreach/application/tenant-guard.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: false,
  },
  {
    rule: 'outreach-does-not-import-other-modules',
    from: 'src/modules/outreach/outreach.module.ts',
    to: 'src/modules/ai-engine/index.ts',
    forbidden: true,
  },
  {
    rule: 'crm-uses-only-public-facades',
    from: 'src/modules/crm/application/crm-service.ts',
    to: 'src/modules/discovery/domain/lead.ts',
    forbidden: true,
  },
  {
    rule: 'crm-uses-only-public-facades',
    from: 'src/modules/crm/application/crm-service.ts',
    to: 'src/modules/discovery/index.ts',
    forbidden: false,
  },
  {
    rule: 'crm-uses-only-public-facades',
    from: 'src/modules/crm/application/crm-service.ts',
    to: 'src/modules/tenant/domain/tenant.ts',
    forbidden: true,
  },
  {
    rule: 'crm-does-not-import-other-modules',
    from: 'src/modules/crm/crm.module.ts',
    to: 'src/modules/outreach/index.ts',
    forbidden: true,
  },
  {
    rule: 'tenant-does-not-import-other-modules',
    from: 'src/modules/tenant/tenant.module.ts',
    to: 'src/modules/billing/index.ts',
    forbidden: true,
  },
  {
    rule: 'modules-use-injected-adapters-not-composition-root',
    from: 'src/modules/billing/billing.module.ts',
    to: 'src/bootstrap/modules.ts',
    forbidden: true,
  },
  {
    rule: 'modules-do-not-read-global-config',
    from: 'src/modules/discovery/discovery.module.ts',
    to: 'src/config/env.ts',
    forbidden: true,
  },
  {
    rule: 'shared-kernel-has-no-upward-dependencies',
    from: 'src/shared/index.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: true,
  },
  {
    rule: 'composition-root-uses-only-public-module-api',
    from: 'src/bootstrap/modules.ts',
    to: 'src/modules/billing/billing.module.ts',
    forbidden: true,
  },
  {
    rule: 'composition-root-uses-only-public-module-api',
    from: 'src/app.ts',
    to: 'src/modules/tenant/index.ts',
    forbidden: false,
  },
];

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(path);
    }
  }

  return files;
}

function relativePath(file: string): string {
  return relative(SRC_ROOT, file).split(sep).join('/');
}

function moduleNameOf(file: string): string | undefined {
  const match = /^modules\/([^/]+)\//.exec(relativePath(file));
  return match?.[1];
}

function isCompositionRoot(file: string): boolean {
  const path = relativePath(file);
  return path === 'app.ts' || path === 'index.ts' || path.startsWith('bootstrap/');
}

function resolveImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) {
    return undefined;
  }

  const target = resolve(dirname(fromFile), specifier);
  const candidates = target.endsWith('.js')
    ? [`${target.slice(0, -'.js'.length)}.ts`]
    : [`${target}.ts`, resolve(target, 'index.ts')];

  return candidates.find((candidate) => existsSync(candidate));
}

function importEdges(files: readonly string[]): readonly ImportEdge[] {
  const edges: ImportEdge[] = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const { importedFiles } = ts.preProcessFile(source, true, true);

    for (const imported of importedFiles) {
      const target = resolveImport(file, imported.fileName);
      if (target !== undefined) {
        edges.push({ fromFile: file, toFile: target });
      }
    }
  }

  return edges;
}

function describeEdge(edge: ImportEdge): string {
  return `${relativePath(edge.fromFile)} -> ${relativePath(edge.toFile)}`;
}

const sourceFiles = listSourceFiles(SRC_ROOT);
const edges = importEdges(sourceFiles);

const loadConfig = createRequire(import.meta.url);
const depcruise = loadConfig('../../.dependency-cruiser.cjs') as DependencyCruiserConfig;
const rules = new Map(depcruise.forbidden.map((rule) => [rule.name, rule] as const));

describe('module boundary import graph', () => {
  it('keeps every cross-module import on the target module public index.ts', () => {
    const violations: string[] = [];

    for (const edge of edges) {
      const fromModule = moduleNameOf(edge.fromFile);
      const toModule = moduleNameOf(edge.toFile);
      if (fromModule === undefined || toModule === undefined || fromModule === toModule) {
        continue;
      }

      if (relativePath(edge.toFile) !== `modules/${toModule}/index.ts`) {
        violations.push(describeEdge(edge));
      }
    }

    expect(violations).toEqual([]);
  });

  it('allows only the documented cross-context facade edges', () => {
    const crossModuleEdges = new Set<string>();

    for (const edge of edges) {
      const fromModule = moduleNameOf(edge.fromFile);
      const toModule = moduleNameOf(edge.toFile);
      if (fromModule !== undefined && toModule !== undefined && fromModule !== toModule) {
        crossModuleEdges.add(`${fromModule}->${toModule}`);
      }
    }

    expect([...crossModuleEdges].sort()).toEqual([
      'ai-engine->discovery',
      'ai-engine->tenant',
      'billing->tenant',
      'crm->discovery',
      'crm->tenant',
      'discovery->tenant',
      'outreach->discovery',
      'outreach->tenant',
    ]);
  });

  it('keeps modules out of the composition root, infrastructure and global config', () => {
    const forbidden = /^(app\.ts|index\.ts|bootstrap\/|infrastructure\/|config\/)/;
    const violations = edges
      .filter((edge) => moduleNameOf(edge.fromFile) !== undefined)
      .filter((edge) => forbidden.test(relativePath(edge.toFile)))
      .map(describeEdge);

    expect(violations).toEqual([]);
  });

  it('keeps the shared kernel free of upward dependencies', () => {
    const upward = /^(app\.ts|index\.ts|bootstrap\/|modules\/|infrastructure\/|config\/)/;
    const violations = edges
      .filter((edge) => relativePath(edge.fromFile).startsWith('shared/'))
      .filter((edge) => upward.test(relativePath(edge.toFile)))
      .map(describeEdge);

    expect(violations).toEqual([]);
  });

  it('lets the composition root reach modules only through index.ts', () => {
    const violations = edges
      .filter((edge) => isCompositionRoot(edge.fromFile))
      .filter((edge) => moduleNameOf(edge.toFile) !== undefined)
      .filter((edge) => {
        const moduleName = moduleNameOf(edge.toFile);
        return relativePath(edge.toFile) !== `modules/${moduleName}/index.ts`;
      })
      .map(describeEdge);

    expect(violations).toEqual([]);
  });

  it('does not re-export infrastructure or HTTP adapters from a module index.ts', () => {
    const violations: string[] = [];

    for (const moduleName of MODULE_NAMES) {
      const indexPath = resolve(MODULES_ROOT, moduleName, 'index.ts');
      const { importedFiles } = ts.preProcessFile(readFileSync(indexPath, 'utf8'), true, true);

      for (const imported of importedFiles) {
        if (
          imported.fileName.startsWith('./infrastructure/') ||
          imported.fileName.startsWith('./interface/')
        ) {
          violations.push(`${moduleName}: ${imported.fileName}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('declares one index.ts per module and matches the module registry', () => {
    const directories = readdirSync(MODULES_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(directories).toEqual([...MODULE_NAMES].sort());

    for (const moduleName of MODULE_NAMES) {
      expect(existsSync(resolve(MODULES_ROOT, moduleName, 'index.ts')), moduleName).toBe(true);
    }
  });
});

describe('dependency-cruiser rule configuration', () => {
  it('declares every boundary rule as a hard error', () => {
    for (const name of BOUNDARY_RULE_NAMES) {
      const rule = rules.get(name);
      expect(rule, name).toBeDefined();
      expect(rule?.severity, name).toBe('error');
    }
  });

  it('keeps circular dependency and unresolved import detection enabled', () => {
    expect(rules.get('no-circular-dependencies')?.to.circular).toBe(true);
    expect(rules.get('no-unresolved-modules')?.to.couldNotResolve).toBe(true);
  });

  it.each(RULE_SAMPLES)('$rule applies to $from -> $to: $forbidden', (sample) => {
    const rule = rules.get(sample.rule);
    expect(rule, sample.rule).toBeDefined();

    const fromPath = rule?.from.path;
    const toPath = rule?.to.path;
    expect(fromPath, sample.rule).toBeDefined();
    expect(toPath, sample.rule).toBeDefined();
    if (fromPath === undefined || toPath === undefined) {
      return;
    }

    const applies = new RegExp(fromPath).test(sample.from) && new RegExp(toPath).test(sample.to);
    expect(applies, `${sample.rule}: ${sample.from} -> ${sample.to}`).toBe(sample.forbidden);
  });
});
