/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'tenant-does-not-import-other-modules',
      severity: 'error',
      comment:
        'A bounded context must never import another bounded context. Integrate through events or ports wired in the composition root.',
      from: { path: '^src/modules/tenant/' },
      to: { path: '^src/modules/(billing|discovery|ai-engine|outreach|crm)/' },
    },
    {
      name: 'billing-uses-only-tenant-public-api',
      severity: 'error',
      comment:
        'Billing may verify tenants only through src/modules/tenant/index.ts. Internal tenant files and tables stay private.',
      from: { path: '^src/modules/billing/' },
      to: { path: '^src/modules/tenant/(?!index\\.ts$).+' },
    },
    {
      name: 'billing-does-not-import-other-modules',
      severity: 'error',
      comment:
        'Billing has exactly one allowed module dependency (the tenant verification façade); every other context is event-based.',
      from: { path: '^src/modules/billing/' },
      to: { path: '^src/modules/(discovery|ai-engine|outreach|crm)/' },
    },
    {
      name: 'discovery-does-not-import-other-modules',
      severity: 'error',
      comment:
        'Discovery may verify tenants only through src/modules/tenant/index.ts. Every other context is event-based.',
      from: { path: '^src/modules/discovery/' },
      to: { path: '^src/modules/(billing|ai-engine|outreach|crm)/' },
    },
    {
      name: 'discovery-uses-only-tenant-public-api',
      severity: 'error',
      comment:
        'Internal tenant files and tables stay private; discovery may import only the tenant public façade.',
      from: { path: '^src/modules/discovery/' },
      to: { path: '^src/modules/tenant/(?!index\\.ts$).+' },
    },
    {
      name: 'ai-engine-uses-only-public-facades',
      severity: 'error',
      comment:
        'The ai-engine may verify tenants and resolve leads only through the tenant and discovery public facades. Internals and tables stay private.',
      from: { path: '^src/modules/ai-engine/' },
      to: { path: '^src/modules/(tenant|discovery)/(?!index\\.ts$).+' },
    },
    {
      name: 'ai-engine-does-not-import-other-modules',
      severity: 'error',
      comment:
        'Billing, outreach and crm are reached asynchronously through outbox events, never as direct imports.',
      from: { path: '^src/modules/ai-engine/' },
      to: { path: '^src/modules/(billing|outreach|crm)/' },
    },
    {
      name: 'outreach-uses-only-public-facades',
      severity: 'error',
      comment:
        'Outreach may verify tenants and resolve lead contact details only through tenant/index.ts and discovery/index.ts. Every other internal and table stays private.',
      from: { path: '^src/modules/outreach/' },
      to: { path: '^src/modules/(tenant|discovery)/(?!index\\.ts$).+' },
    },
    {
      name: 'outreach-does-not-import-other-modules',
      severity: 'error',
      comment:
        'Billing, the ai-engine and crm are reached asynchronously through outbox events, never as direct imports.',
      from: { path: '^src/modules/outreach/' },
      to: { path: '^src/modules/(billing|ai-engine|crm)/' },
    },
    {
      name: 'crm-uses-only-public-facades',
      severity: 'error',
      comment:
        'The crm may verify tenants and read leads only through tenant/index.ts and discovery/index.ts. No other context table is reachable.',
      from: { path: '^src/modules/crm/' },
      to: { path: '^src/modules/(tenant|discovery)/(?!index\\.ts$).+' },
    },
    {
      name: 'crm-does-not-import-other-modules',
      severity: 'error',
      comment:
        'Billing, the ai-engine and outreach are other contexts; the crm reaches them through events or composition-root injection, never imports.',
      from: { path: '^src/modules/crm/' },
      to: { path: '^src/modules/(billing|ai-engine|outreach)/' },
    },
    {
      name: 'modules-use-injected-adapters-not-composition-root',
      severity: 'error',
      comment:
        'Modules receive database, logger and event bus through ModuleContext. Importing concrete adapters would couple the domain to the runtime.',
      from: { path: '^src/modules/' },
      to: { path: '^src/(app\\.ts|index\\.ts|bootstrap/|infrastructure/)' },
    },
    {
      name: 'modules-do-not-read-global-config',
      severity: 'error',
      comment:
        'Integration configuration is injected by the composition root as explicit factory arguments. Modules must not reach into the global config object.',
      from: { path: '^src/modules/' },
      to: { path: '^src/config/' },
    },
    {
      name: 'shared-kernel-has-no-upward-dependencies',
      severity: 'error',
      from: { path: '^src/shared/' },
      to: { path: '^src/(app\\.ts|index\\.ts|bootstrap/|modules/|infrastructure/|config/)' },
    },
    {
      name: 'composition-root-uses-only-public-module-api',
      severity: 'error',
      comment: 'Only src/<module>/index.ts is public. Everything else is module-private.',
      from: { path: '^src/(app\\.ts|index\\.ts|bootstrap/)' },
      to: { path: '^src/modules/[^/]+/(?!index\\.ts$).+' },
    },
    {
      name: 'no-circular-dependencies',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-unresolved-modules',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(node_modules|dist|coverage)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'node', 'default'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
