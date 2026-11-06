import type { Logger } from '../../../../shared/index.js';
import { invalidScoringConfiguration, scoringConfigurationConflict } from '../../domain/errors.js';
import type {
  QualificationThresholds,
  ScoringRules,
  ScoringWeights,
  WarmthThresholds,
} from '../../domain/scoring.js';
import { ScoringConfiguration } from '../../domain/scoring-configuration.js';
import {
  AI_ENGINE_EVENT_TYPES,
  type ScoringConfigurationUpdatedEventPayload,
} from '../ai-engine-events.js';
import type { LeadScoringRepository, OutboxEventRecord } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toScoringConfigurationView, type ScoringConfigurationView } from '../views.js';

export interface UpdateScoringConfigurationCommand {
  readonly expectedVersion: number;
  readonly weights: ScoringWeights;
  readonly warmthThresholds: WarmthThresholds;
  readonly qualificationThresholds: QualificationThresholds;
}

const MAX_VERSION = 2_147_483_646;

/**
 * Replaces a tenant's scoring configuration using optimistic concurrency.
 *
 * The configuration is validated in the domain before the write, and the
 * repository only applies it when `expectedVersion` still matches. The outbox
 * event is written in the same transaction as the configuration row.
 */
export class UpdateScoringConfigurationHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(
    tenantId: string,
    command: UpdateScoringConfigurationCommand,
  ): Promise<ScoringConfigurationView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    if (
      !Number.isSafeInteger(command.expectedVersion) ||
      command.expectedVersion < 0 ||
      command.expectedVersion > MAX_VERSION
    ) {
      throw invalidScoringConfiguration(
        'expectedVersion',
        `expectedVersion must be an integer between 0 and ${MAX_VERSION}`,
      );
    }

    const rules: ScoringRules = {
      weights: command.weights,
      warmthThresholds: command.warmthThresholds,
      qualificationThresholds: command.qualificationThresholds,
    };
    const updatedAt = this.now();
    const configuration = ScoringConfiguration.create({
      tenantId,
      version: command.expectedVersion + 1,
      rules,
      updatedAt,
    });

    const payload: ScoringConfigurationUpdatedEventPayload = {
      tenantId,
      version: configuration.version,
      weights: configuration.weights,
      warmthThresholds: configuration.warmthThresholds,
      qualificationThresholds: configuration.qualificationThresholds,
      updatedAt: updatedAt.toISOString(),
    };
    const outbox: OutboxEventRecord = {
      tenantId,
      eventType: AI_ENGINE_EVENT_TYPES.scoringConfigurationUpdated,
      payload,
      occurredAt: updatedAt,
    };

    const saved = await this.repository.saveConfiguration(
      configuration,
      command.expectedVersion,
      outbox,
    );
    if (saved === undefined) {
      throw scoringConfigurationConflict(command.expectedVersion);
    }

    this.logger.info({ tenantId, version: saved.version }, 'scoring configuration updated');

    return toScoringConfigurationView(saved);
  }
}
