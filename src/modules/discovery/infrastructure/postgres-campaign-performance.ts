import type { Database } from '../../../shared/ports/database.js';
import type {
  CampaignPerformanceEntry,
  CampaignPerformanceLookup,
  CampaignPerformanceSnapshot,
} from '../application/campaign-performance.js';

interface CampaignRow extends Record<string, unknown> {
  readonly key: string;
  readonly name: string;
  readonly channel: string;
  readonly external_campaign_id: string | null;
  readonly spend_cents: number;
  readonly platform_leads: number;
}

/**
 * PostgreSQL adapter for acquisition spend.
 *
 * Client-owned campaigns are joined to the provider metrics cache through
 * `external_campaign_id`; provider-only campaigns are returned separately so
 * no spend is counted twice. Attribution totals are joined in the CRM service,
 * which is the only place that knows about pipeline revenue.
 */
export class PostgresCampaignPerformance implements CampaignPerformanceLookup {
  constructor(private readonly database: Database) {}

  async getPerformance(tenantId: string): Promise<CampaignPerformanceSnapshot> {
    const [marketing, providerOnly] = await Promise.all([
      this.database.query<CampaignRow>(
        `SELECT c.public_key AS key,
                c.name,
                c.channel,
                c.external_campaign_id,
                COALESCE(m.spend_cents, 0) AS spend_cents,
                COALESCE(m.leads, 0) AS platform_leads
         FROM discovery.campaigns c
         LEFT JOIN discovery.campaign_metrics m
           ON m.tenant_id = c.tenant_id
          AND c.external_campaign_id IS NOT NULL
          AND m.external_campaign_id = c.external_campaign_id
         WHERE c.tenant_id = $1
           AND c.status <> 'archived'
         ORDER BY c.created_at DESC, c.id ASC`,
        [tenantId],
      ),
      this.database.query<CampaignRow>(
        `SELECT m.external_campaign_id AS key,
                m.name,
                'facebook' AS channel,
                m.external_campaign_id,
                m.spend_cents,
                m.leads AS platform_leads
         FROM discovery.campaign_metrics m
         WHERE m.tenant_id = $1
           AND NOT EXISTS (
             SELECT 1
             FROM discovery.campaigns c
             WHERE c.tenant_id = m.tenant_id
               AND c.external_campaign_id = m.external_campaign_id
               AND c.status <> 'archived'
           )
         ORDER BY m.spend_cents DESC, m.name ASC`,
        [tenantId],
      ),
    ]);

    const campaigns: CampaignPerformanceEntry[] = [...marketing.rows, ...providerOnly.rows].map(
      (row) => ({
        key: row.key,
        name: row.name,
        channel: row.channel,
        externalCampaignId: row.external_campaign_id,
        spendCents: Number(row.spend_cents),
        platformLeads: Number(row.platform_leads),
      }),
    );

    return { campaigns };
  }
}
