/*
 * guard.mjs <historian pid> <influxdb3 pid>: stops the historian's InfluxDB when the historian is gone (killed without
 * running its exit handlers, e.g. Stop-Process -Force or kill -9). Ends by itself when InfluxDB is gone too.
 */
const [parent, child] = process.argv.slice(2).map(Number);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
setInterval(() => {
  if (!alive(child)) { process.exit(0); }
  if (!alive(parent)) { try { process.kill(child, 'SIGKILL'); } catch { /* gone */ } process.exit(0); }
}, 1000);
