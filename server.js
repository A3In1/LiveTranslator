// Entry point: `npm start` (reads .env). See README.md.
const twilio = require('twilio');
const { loadConfig, missingForPhone } = require('./src/config');
const { createApp } = require('./src/app');
const { createProviders } = require('./src/providers');
const { createLatencyLog } = require('./src/latency');
const { createCostLog } = require('./src/costs');

const config = loadConfig();
const missing = missingForPhone(config);
if (missing.length) {
  console.error(`Missing in .env for MODE=${config.mode}, PIPELINE=${config.pipeline}: ${missing.join(', ')}`);
  process.exit(1);
}

const twilioClient = twilio(config.twilio.accountSid, config.twilio.authToken);
// Echo mode needs no Groq key; system lines then stay in English for languages without written-out lines.
const providers = createProviders(config, { twilioClient });
const latency = createLatencyLog({ file: config.latencyLog });
const costs = createCostLog({ file: config.costLog });
const { server } = createApp({ config, twilioClient, latency, costs, ...providers });

server.listen(config.port, () => {
  console.log(`Live translator (MODE=${config.mode}, PIPELINE=${config.pipeline}) on port ${config.port}`);
  console.log(`  translation: ${providers.names.translate}; speech in: ${providers.names.stt}; speech out: ${providers.names.tts}`);
  console.log(`  number guard ${config.guard ? 'on' : 'off'}; summary ${config.summary.enabled ? `on (SMS ${config.summary.sms ? 'on' : 'off'})` : 'off'}`);
  console.log(`Twilio voice webhook: https://${config.publicHost}/voice`);
});
