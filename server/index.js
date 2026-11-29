// Entry point: prepares storage and yt-dlp, then starts the web server.
const fs = require('fs');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const jobs = require('./jobs');
const ytdlp = require('./ytdlp');
const app = require('./app');

async function main() {
  // Hosted servers must have a way to sign in; otherwise anyone who finds the URL could sign up.
  const hasAccounts = db.users.count() > 0 || Boolean(config.ADMIN_PASSWORD);
  if (!config.IS_LOCAL && !hasAccounts && !config.ALLOW_SIGNUP) {
    console.error('Refusing to listen publicly without an account. Set ADMIN_PASSWORD (or ALLOW_SIGNUP=1).');
    process.exit(1);
  }

  await auth.seedAdmin();

  // Start from a clean temp folder: no files from a previous run remain.
  fs.rmSync(config.JOBS_ROOT, { recursive: true, force: true });
  fs.mkdirSync(config.JOBS_ROOT, { recursive: true });

  // Drop expired sessions once an hour.
  setInterval(() => db.sessions.purge(), 60 * 60 * 1000).unref();

  if (config.AUTO_UPDATE) {
    setTimeout(() => ytdlp.updateYtDlp(() => jobs.runningCount() > 0), 10 * 1000).unref();
    setInterval(() => ytdlp.updateYtDlp(() => jobs.runningCount() > 0), config.UPDATE_EVERY_MS).unref();
  }

  app.listen(config.PORT, config.HOST, () => {
    const mode = config.IS_LOCAL ? 'local' : 'hosted';
    console.log(`YouTube downloader (${mode}) running on http://${config.HOST}:${config.PORT}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
