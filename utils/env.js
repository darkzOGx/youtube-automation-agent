const path = require('path');

// Resolve from the project root so .env is found whatever directory the app is started from.
// Variables already set in the shell win over .env.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// The example files ship values like "your-openai-api-key-here" and "YOUR_CLIENT_ID...".
function isConfigured(value) {
  return typeof value === 'string' && value.trim() !== '' && !/^your[-_]/i.test(value.trim());
}

// First value that is really filled in, or undefined.
function firstConfigured(...values) {
  return values.find(isConfigured);
}

// API keys for the AI services, from config/credentials.json or the environment (.env)
function resolveAIKeys({ openai, replicate, elevenLabs } = {}) {
  return {
    openai: firstConfigured(openai?.apiKey, process.env.OPENAI_API_KEY),
    replicate: firstConfigured(replicate?.apiKey, process.env.REPLICATE_API_KEY),
    elevenLabs: firstConfigured(elevenLabs?.apiKey, process.env.ELEVENLABS_API_KEY),
    elevenLabsVoiceId: firstConfigured(elevenLabs?.voiceId, process.env.ELEVENLABS_VOICE_ID)
  };
}

module.exports = { isConfigured, resolveAIKeys };
