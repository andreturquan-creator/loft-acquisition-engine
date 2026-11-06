import { configurationDataCorrupt, invalidScoringConfiguration } from './errors.js';
import { isUuid } from './identifiers.js';
import {
  DEFAULT_SCORING_RULES,
  ruleViolation,
  type QualificationThresholds,
  type ScoringRules,
  type ScoringWeights,
  type WarmthThresholds,
} from './scoring.js';

export interface ScoringConfigurationSnapshot {
  readonly tenantId: string;
  readonly version: number;
  readonly weights: ScoringWeights;
  readonly warmthThresholds: WarmthThresholds;
  readonly qualificationThresholds: QualificationThresholds;
  readonly updatedAt: Date | null;
}

export interface CreateScoringConfigurationInput {
  readonly tenantId: string;
  readonly version: number;
  readonly rules: ScoringRules;
  readonly updatedAt: Date;
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function copyRules(rules: ScoringRules): ScoringRules {
  return {
    weights: { ...rules.weights },
    warmthThresholds: { ...rules.warmthThresholds },
    qualificationThresholds: { ...rules.qualificationThresholds },
  };
}

/**
 * Tenant-owned scoring configuration.
 *
 * Version 0 is the implicit default that applies until a tenant saves settings.
 * Once persisted, every update increments the version, and the repository only
 * applies a write when the caller's expected version still matches. That makes
 * configuration changes safe under concurrent admin requests.
 */
export class ScoringConfiguration {
  private constructor(private readonly snapshot: ScoringConfigurationSnapshot) {}

  static defaults(tenantId: string): ScoringConfiguration {
    if (!isUuid(tenantId)) {
      throw invalidScoringConfiguration('tenantId', 'tenantId must be a UUID');
    }

    return new ScoringConfiguration({
      tenantId,
      version: 0,
      weights: { ...DEFAULT_SCORING_RULES.weights },
      warmthThresholds: { ...DEFAULT_SCORING_RULES.warmthThresholds },
      qualificationThresholds: { ...DEFAULT_SCORING_RULES.qualificationThresholds },
      updatedAt: null,
    });
  }

  static create(input: CreateScoringConfigurationInput): ScoringConfiguration {
    if (!isUuid(input.tenantId)) {
      throw invalidScoringConfiguration('tenantId', 'tenantId must be a UUID');
    }
    if (!Number.isSafeInteger(input.version) || input.version < 1) {
      throw invalidScoringConfiguration('version', 'version must be a positive integer');
    }

    const violation = ruleViolation(input.rules);
    if (violation !== undefined) {
      throw invalidScoringConfiguration(violation.field, violation.message);
    }
    if (!isValidDate(input.updatedAt)) {
      throw invalidScoringConfiguration('updatedAt', 'updatedAt must be a valid date');
    }

    return new ScoringConfiguration({
      tenantId: input.tenantId,
      version: input.version,
      ...copyRules(input.rules),
      updatedAt: copyDate(input.updatedAt),
    });
  }

  static reconstitute(snapshot: ScoringConfigurationSnapshot): ScoringConfiguration {
    if (!isUuid(snapshot.tenantId)) {
      throw configurationDataCorrupt('tenant_id');
    }
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 0) {
      throw configurationDataCorrupt('version');
    }

    const rules: ScoringRules = {
      weights: snapshot.weights,
      warmthThresholds: snapshot.warmthThresholds,
      qualificationThresholds: snapshot.qualificationThresholds,
    };
    const violation = ruleViolation(rules);
    if (violation !== undefined) {
      throw configurationDataCorrupt(violation.field);
    }

    if (snapshot.updatedAt === null) {
      if (snapshot.version !== 0) {
        throw configurationDataCorrupt('updated_at');
      }
    } else if (!isValidDate(snapshot.updatedAt)) {
      throw configurationDataCorrupt('updated_at');
    }

    return new ScoringConfiguration({
      tenantId: snapshot.tenantId,
      version: snapshot.version,
      ...copyRules(rules),
      updatedAt: snapshot.updatedAt === null ? null : copyDate(snapshot.updatedAt),
    });
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get version(): number {
    return this.snapshot.version;
  }

  get weights(): ScoringWeights {
    return { ...this.snapshot.weights };
  }

  get warmthThresholds(): WarmthThresholds {
    return { ...this.snapshot.warmthThresholds };
  }

  get qualificationThresholds(): QualificationThresholds {
    return { ...this.snapshot.qualificationThresholds };
  }

  get updatedAt(): Date | null {
    return this.snapshot.updatedAt === null ? null : copyDate(this.snapshot.updatedAt);
  }

  get rules(): ScoringRules {
    return copyRules({
      weights: this.snapshot.weights,
      warmthThresholds: this.snapshot.warmthThresholds,
      qualificationThresholds: this.snapshot.qualificationThresholds,
    });
  }

  toSnapshot(): ScoringConfigurationSnapshot {
    return {
      tenantId: this.snapshot.tenantId,
      version: this.snapshot.version,
      ...copyRules(this.rules),
      updatedAt: this.snapshot.updatedAt === null ? null : copyDate(this.snapshot.updatedAt),
    };
  }
}
