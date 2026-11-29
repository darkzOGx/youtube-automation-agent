// Editorial rules from CLAUDE.md, shared by the script prompt and the claim check.
const EDITORIAL_RULES = [
  'Only established historical facts. Every factual claim must be backed by one of the supplied research sources.',
  'Drop any claim the supplied sources do not support. Do not fill gaps from memory.',
  'No predictions about the future.',
  'Label theories and debated interpretations clearly as such ("historians debate...", "one theory is...").',
  'Political history: neutral and factual, give multiple viewpoints, no opinions. Take extra care with modern and Indian politics.',
  'Disasters: no graphic depictions of death or injury. Focus on causes, science, response and impact.',
  'Archaeology: separate confirmed findings from interpretation. Avoid pseudo-history.'
];

function editorialRulesText() {
  return EDITORIAL_RULES.map(rule => `- ${rule}`).join('\n');
}

// Sources as the model sees them: URL, title and the fetched excerpt that backs claims.
function sourcesForPrompt(sources = []) {
  return sources
    .filter(source => source?.url)
    .map(source => `[${source.url}] ${source.title || ''}\n${source.excerpt || '(no excerpt fetched; only use for what its title clearly states)'}`)
    .join('\n\n') || 'No research sources were found. Make no factual claims.';
}

module.exports = { EDITORIAL_RULES, editorialRulesText, sourcesForPrompt };
