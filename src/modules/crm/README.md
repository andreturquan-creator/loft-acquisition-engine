# CRM module

Owns the commercial journey after a lead is captured.

| Concern                        | Table                                         |
| ------------------------------ | --------------------------------------------- |
| Pipeline stage + stage history | `crm.lead_pipelines`, `crm.lead_stage_events` |
| Appointments                   | `crm.appointments`                            |
| Quotations                     | `crm.quotations`                              |
| Deals / revenue                | `crm.deals`                                   |

## Boundaries

- Reads leads only through `discovery`'s `CrmLeadDirectory` facade.
- Reads campaign spend only through `discovery`'s `CampaignPerformanceLookup`.
- Verifies tenant eligibility only through `tenant`'s `TenantVerificationService`.
- Every repository method takes `tenant_id` first; there is no id-only write.

## Stage machine

```
new → contacted → qualified → appointment_booked → quoted → won | lost
```

`won` and `lost` are terminal. Appointment creation advances an early lead to
`appointment_booked`; preparing a quotation advances it to `quoted`; winning or
losing the deal closes the stage. System-driven advances are best-effort and
never fail the appointment/quotation operation.

## Money

All amounts are integer pence (GBP), matching the platform convention. There is
at most one deal per lead (`deals_tenant_lead_uq`), so revenue cannot be double
counted.
