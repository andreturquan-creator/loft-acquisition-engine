import { sequenceNotFound } from '../../domain/errors.js';
import type { SequenceStatus } from '../../domain/sequence.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toSequenceView, type SequenceView } from '../views.js';

export interface ListSequencesQuery {
  readonly status?: SequenceStatus;
  readonly limit?: number;
}

const DEFAULT_LIMIT = 25;

export class GetSequenceHandler {
  constructor(
    private readonly repository: SequenceRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, sequenceId: string): Promise<SequenceView> {
    await this.tenantGuard.requireTenant(tenantId);

    const sequence = await this.repository.findById(tenantId, sequenceId);
    if (sequence === undefined) {
      throw sequenceNotFound();
    }
    return toSequenceView(sequence);
  }
}

export class ListSequencesHandler {
  constructor(
    private readonly repository: SequenceRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, query: ListSequencesQuery = {}): Promise<readonly SequenceView[]> {
    await this.tenantGuard.requireTenant(tenantId);

    const sequences = await this.repository.list(tenantId, {
      limit: query.limit ?? DEFAULT_LIMIT,
      ...(query.status === undefined ? {} : { status: query.status }),
    });

    return sequences.map(toSequenceView);
  }
}
