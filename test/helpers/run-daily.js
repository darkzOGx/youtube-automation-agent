// Runs one daily generation in the app at argv[2] and prints what was stored.
// With "rendered" as argv[3], narration and rendering are stubbed to produce real files.
const path = require('path');
const fs = require('fs').promises;

(async () => {
  const [, , root, mode] = process.argv;
  const { YouTubeAutomationAgent } = require(path.join(root, 'index.js'));
  const app = new YouTubeAutomationAgent();
  if (!await app.initialize()) throw new Error('did not initialize');

  if (mode === 'rendered') {
    const generator = app.agents.production.aiVideoGenerator;
    generator.generateTTSAudio = async (text, output) => {
      await fs.writeFile(output, 'audio');
      return output;
    };
    generator.generateVideo = async (script, visuals, audio, output) => {
      await fs.writeFile(output, 'video');
      return output;
    };
  }

  await app.scheduler.runDailyContentGeneration();

  const events = await app.db.getAllRows('SELECT * FROM automation_events');
  const productions = await app.db.getAllRows('SELECT id, status FROM productions');
  const queue = await app.db.getAllRows('SELECT production_id, status FROM publish_schedule');
  console.log(`RESULT ${JSON.stringify({ events, productions, queue })}`);
  process.exit(0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
