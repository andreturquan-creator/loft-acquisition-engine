export const MODULE_NAMES = [
  'tenant',
  'billing',
  'discovery',
  'ai-engine',
  'outreach',
  'crm',
] as const;

export type ModuleName = (typeof MODULE_NAMES)[number];

/**
 * Canonical start/stop order. It is deliberately independent of the order in
 * MODULES_ENABLED so deployment configuration cannot silently change lifecycle
 * semantics.
 */
export const MODULE_ORDER: readonly ModuleName[] = MODULE_NAMES;
