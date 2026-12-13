// Entry point: `npm start` (reads .env). See README.md.
const twilio = require('twilio');
const { loadConfig, missingForPhone } = require('./src/config');
const { createApp } = require('./src/app');
const { createGroqTranslator } = require('./src/translator');
const { createLatencyLog } = require('./src/latency');

const config = loadConfig();
const missing = missingForPhone(config);
if (missing.length) {
  console.error(`Missing in .env for MODE=${config.mode}: ${missing.join(', ')}`);
  process.exit(1);
}

// Echo mode needs no Groq key; system lines then stay in English for languages other than en/hi.
const translate = config.groq.apiKey
  ? createGroqTranslator(config.groq)
  : async function* noTranslator() { throw new Error('GROQ_API_KEY is not set'); };
const twilioClient = twilio(config.twilio.accountSid, config.twilio.authToken);
const latency = createLatencyLog({ file: config.latencyLog });
const { server } = createApp({ config, twilioClient, translate, latency });

server.listen(config.port, () => {
  console.log(`Live translator (MODE=${config.mode}, model ${config.groq.model}) on port ${config.port}`);
  console.log(`Twilio voice webhook: https://${config.publicHost}/voice`);
});
