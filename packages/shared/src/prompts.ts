export function renderPromptTemplate(
  template: string,
  variables: Record<string, string | number | boolean | null | undefined>
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(variables, key) && variables[key] !== undefined) {
      return String(variables[key] ?? '');
    }
    return match;
  });
}

export function extractTemplateVariables(template: string): string[] {
  const vars = new Set<string>();
  for (const m of template.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
    vars.add(m[1]);
  }
  return Array.from(vars);
}
