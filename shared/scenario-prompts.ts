import { scenarioPromptLocales } from './scenario-prompt-locales.ts';
import { fillScenarioTemplate, type ScenarioDefinition, type ScenarioStepDefinition } from './scenarios.ts';

type Brief = Record<string, string | string[]>;
type Draft = Record<string, unknown>;

function promptLocale(locale: string): string {
  const requested = locale.toLowerCase().replaceAll('_', '-');
  const language = requested.split('-')[0];
  const supported = Object.keys(scenarioPromptLocales);
  return supported.find(key => key.toLowerCase() === requested)
    ?? supported.find(key => key.toLowerCase().split('-')[0] === language)
    ?? 'en';
}

export function appendScenarioCreativeContext(prompt: string, scenario: ScenarioDefinition, brief: Brief, locale: string): string {
  const terms = scenarioPromptLocales[promptLocale(locale)].terms;
  const extra: string[] = [];
  if (scenario.id === 'black-friday') {
    const guard = 'Product facts: use only supplied facts; do not invent prices, offers, brands, reviews or source extraction.';
    if (!prompt.includes(guard)) extra.push(guard);
    if (brief.commerceGoal === 'review-shorts') {
      const reviewGuard = 'Buyer review Shorts require supplied review evidence and its source. Stop if either is missing.';
      if (!prompt.includes(reviewGuard)) extra.push(reviewGuard);
    }
  }
  const commerceDirections: Record<string, string> = {
    bold: 'Flash sale punch; high contrast promotional layout',
    premium: 'Quiet luxury; editorial lighting and generous whitespace',
    informative: 'Clean studio product photography',
    friendly: 'Warm lifestyle; natural daylight and gifting atmosphere',
  };
  if (scenario.id === 'black-friday' && !brief.visualStyle && typeof brief.tone === 'string' && commerceDirections[brief.tone]) {
    const direction = `Visual direction: ${commerceDirections[brief.tone]}`;
    if (!prompt.includes(direction)) extra.push(direction);
  }
  for (const id of ['idea', 'tone', 'visualStyle', 'brandTone', 'commerceGoal', 'aspect', ...(brief.commerceGoal === 'review-shorts' ? ['buyerReviews', 'reviewSourceUrl'] : [])]) {
    const field = scenario.briefFields.find(item => item.id === id);
    const raw = brief[id];
    const value = Array.isArray(raw) ? raw.join(', ') : raw?.trim();
    if (!field || !value) continue;
    const option = field.options?.find(item => item.id === value);
    const label = terms[field.label] ?? field.label;
    const shown = option ? terms[option.label] ?? option.label : value;
    const line = `${label}: ${shown}`;
    if (!prompt.includes(line) && !prompt.includes(`${label}：${shown}`)) extra.push(line);
  }
  return [prompt, ...extra].filter(Boolean).join('\n');
}

export function scenarioStepPrompt(
  scenario: ScenarioDefinition,
  step: ScenarioStepDefinition,
  brief: Brief,
  locale: string,
): string {
  if (!step.promptTemplate) return '';
  const language = promptLocale(locale);
  const { actions, terms } = scenarioPromptLocales[language];
  const instruction = actions[step.id];
  if (!instruction) return fillScenarioTemplate(step.promptTemplate, brief);

  const list = new Intl.ListFormat(language, { style: 'short', type: 'unit' });
  const separator = language === 'zh-CN' || language === 'ja' ? '：' : language === 'fr' ? '\u00a0: ' : ': ';
  const fieldIds = [...new Set(Array.from(step.promptTemplate.matchAll(/\{(\w+)\}/g), match => match[1]))];
  const lines = [instruction];
  for (const id of fieldIds) {
    const field = scenario.briefFields.find(item => item.id === id);
    const raw = brief[id];
    const values = (Array.isArray(raw) ? raw : [raw ?? '']).map(value => value.trim()).filter(Boolean);
    if (!field || !values.length) continue;
    const localized = values.map(value => {
      const option = field.options?.find(item => item.id === value);
      return option ? terms[option.label] ?? option.label : value;
    });
    lines.push(`${terms[field.label] ?? field.label}${separator}${list.format(localized)}`);
  }
  return scenario.id === 'black-friday' ? appendScenarioCreativeContext(lines.join('\n'), scenario, brief, locale) : lines.join('\n');
}

export function isAutomaticScenarioPrompt(
  scenario: ScenarioDefinition,
  step: ScenarioStepDefinition,
  brief: Brief,
  draft: Draft,
): boolean {
  if (!step.promptTemplate || draft.promptEdited === true) return false;
  if (typeof draft.prompt !== 'string' || !draft.prompt.trim()) return true;
  // A step with a saved iteration can still carry the seed from before the brief was filled in.
  const storedLocale = draft.promptLocale;
  if (typeof storedLocale === 'string') {
    return draft.prompt === scenarioStepPrompt(scenario, step, brief, storedLocale)
      || draft.prompt === scenarioStepPrompt(scenario, step, {}, storedLocale);
  }
  // Legacy drafts stored the English template output without identifying its locale.
  return draft.prompt === fillScenarioTemplate(step.promptTemplate, brief)
    || draft.prompt === fillScenarioTemplate(step.promptTemplate, {});
}

export function resolveScenarioStepPrompt(
  scenario: ScenarioDefinition,
  step: ScenarioStepDefinition,
  brief: Brief,
  draft: Draft,
  locale: string,
): string {
  return isAutomaticScenarioPrompt(scenario, step, brief, draft)
    ? scenarioStepPrompt(scenario, step, brief, locale)
    : typeof draft.prompt === 'string' ? draft.prompt : '';
}
