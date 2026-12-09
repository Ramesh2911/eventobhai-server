const app = require('./app');
const env = require('./config/env');

app.listen(env.port, () => {
  console.log(`\n  EventoBhai API listening on http://localhost:${env.port}`);
  console.log(`  Health:  http://localhost:${env.port}/health`);
  console.log(`  Base:    http://localhost:${env.port}/api/v1\n`);
});
