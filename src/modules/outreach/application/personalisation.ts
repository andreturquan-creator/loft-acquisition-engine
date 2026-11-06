import { describePropertyType } from '../domain/channel.js';
import type { LeadQualification, LeadWarmth } from '../domain/lead-signals.js';
import type { LeadContactRecord } from './ports/lead-directory.js';

/**
 * Values available to `{{variable}}` placeholders.
 *
 * Only facts that are true for this lead are exposed: a template that needs
 * `{{score}}` is rejected for a manual follow-up, because inventing a score
 * would send the homeowner a fabricated statement. Missing contact data falls
 * back to neutral wording so a follow-up is never blocked by a blank field.
 */
export interface PersonalisationInput {
  readonly lead: LeadContactRecord;
  readonly senderName: string;
  readonly warmth?: LeadWarmth;
  readonly qualification?: LeadQualification;
  readonly score?: number;
  readonly timeline?: string | null;
  readonly budgetBand?: string | null;
  readonly extra?: Readonly<Record<string, string>>;
}

function humanize(value: string): string {
  return value.trim().replace(/[_-]+/g, ' ').toLowerCase();
}

function firstNameOf(fullName: string | null): string {
  if (fullName === null) {
    return 'there';
  }
  const first = fullName.trim().split(/\s+/)[0];
  return first === undefined || first.length === 0 ? 'there' : first;
}

export function buildTemplateVariables(
  input: PersonalisationInput,
): Readonly<Record<string, string>> {
  const { lead } = input;
  const variables: Record<string, string> = {
    firstName: firstNameOf(lead.fullName),
    fullName: lead.fullName ?? 'there',
    postcode: lead.postcode ?? 'your area',
    propertyType: describePropertyType(lead.propertyType),
    warmth: input.warmth ?? lead.warmth,
    senderName: input.senderName,
  };

  if (input.qualification !== undefined) {
    variables.qualification = input.qualification;
  }
  if (input.score !== undefined) {
    variables.score = String(input.score);
  }
  if (input.timeline !== undefined && input.timeline !== null && input.timeline.length > 0) {
    variables.timeline = humanize(input.timeline);
  }
  if (input.budgetBand !== undefined && input.budgetBand !== null && input.budgetBand.length > 0) {
    variables.budgetBand = humanize(input.budgetBand);
  }

  if (input.extra !== undefined) {
    for (const [name, value] of Object.entries(input.extra)) {
      variables[name] = value;
    }
  }

  return variables;
}
