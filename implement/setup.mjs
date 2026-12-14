/* Workflow step: the app's own setup commands (setup.run), in order, in the
   app's checkout. A failing one stops the run. They run before the model has
   changed anything (the repository's own code), and they need the internet,
   so they run outside the sandbox the proof uses. */
import { readRepoConfig } from '../lib/repo-config.mjs';
import { sh } from './core.mjs';

const { config } = readRepoConfig('.');
for (const cmd of config.setup.run) {
  console.log('$ ' + cmd);
  const r = sh(cmd, { cwd: '.', timeoutMs: 20 * 60 * 1000, sandbox: false });
  console.log(r.output);
  if (r.code !== 0) { console.error(`setup failed (${r.code}): ${cmd}`); process.exit(1); }
}
