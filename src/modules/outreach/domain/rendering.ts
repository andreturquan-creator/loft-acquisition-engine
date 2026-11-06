import { invalidTemplateInput, missingTemplateVariable } from './errors.js';

/**
 * Template rendering.
 *
 * Templates are plain text (never HTML) so a lead-supplied value can never
 * become markup. The syntax is intentionally tiny: `{{variable}}`. Anything
 * that looks like a placeholder but does not match the variable grammar is
 * rejected when the template is written, which keeps rendering total.
 */
const VARIABLE_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const VARIABLE_VALUE_MAX_LENGTH = 500;

export interface RenderedVariable {
  readonly name: string;
  readonly value: string;
}

function countOccurrences(text: string, token: string): number {
  let count = 0;
  let index = text.indexOf(token);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(token, index + token.length);
  }
  return count;
}

/**
 * Validates placeholder syntax and returns the variables a template needs, in
 * first-occurrence order. WhatsApp template parameters are positional, so the
 * order is part of the template's contract and is persisted with it.
 */
export function parseTemplateVariables(...texts: readonly (string | null)[]): readonly string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const text of texts) {
    if (text === null) {
      continue;
    }

    if (countOccurrences(text, '{{') !== countOccurrences(text, '}}')) {
      throw invalidTemplateInput(
        'template',
        'Template contains an unbalanced placeholder; use the form {{variable}}',
      );
    }

    let cursor = 0;
    for (;;) {
      const open = text.indexOf('{{', cursor);
      if (open === -1) {
        break;
      }
      const close = text.indexOf('}}', open + 2);
      if (close === -1) {
        throw invalidTemplateInput(
          'template',
          'Template contains an unclosed placeholder; use the form {{variable}}',
        );
      }

      const rawName = text.slice(open + 2, close).trim();
      if (!VARIABLE_NAME_PATTERN.test(rawName)) {
        throw invalidTemplateInput(
          'template',
          `Template placeholder "{{${rawName}}}" is not a valid variable name`,
        );
      }
      if (!seen.has(rawName)) {
        seen.add(rawName);
        ordered.push(rawName);
      }

      cursor = close + 2;
    }
  }

  return ordered;
}

function normalizeValue(value: string, name: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw missingTemplateVariable(field, name);
  }
  return normalized.slice(0, VARIABLE_VALUE_MAX_LENGTH);
}

/**
 * Substitutes every placeholder with its value. A missing value is a client
 * error rather than a silently blank message, because a blank line reads like a
 * system fault to the homeowner receiving it.
 */
export function renderTemplate(
  text: string,
  values: Readonly<Record<string, string>>,
  field: string,
): string {
  let cursor = 0;
  let rendered = '';

  for (;;) {
    const open = text.indexOf('{{', cursor);
    if (open === -1) {
      rendered += text.slice(cursor);
      return rendered;
    }
    const close = text.indexOf('}}', open + 2);
    if (close === -1) {
      throw invalidTemplateInput(field, 'Template contains an unclosed placeholder');
    }

    const name = text.slice(open + 2, close).trim();
    const value = values[name];
    if (value === undefined) {
      throw missingTemplateVariable(field, name);
    }

    rendered += text.slice(cursor, open);
    rendered += normalizeValue(value, name, field);
    cursor = close + 2;
  }
}

/**
 * Ordered provider parameters for a rendered template. WhatsApp requires the
 * positional order declared by the approved template, so it is derived from the
 * stored variable list rather than from the values object.
 */
export function orderedVariables(
  names: readonly string[],
  values: Readonly<Record<string, string>>,
  field: string,
): readonly RenderedVariable[] {
  return names.map((name) => {
    const value = values[name];
    if (value === undefined) {
      throw missingTemplateVariable(field, name);
    }
    return { name, value: normalizeValue(value, name, field) };
  });
}
