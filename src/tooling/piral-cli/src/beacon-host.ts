/**
 * Entry point of the detached beacon process. Started by the
 * piral-cli when no beacon is running yet; exits on its own once
 * no debug process is connected any more.
 */
import { startBeaconServer } from './beacon/server';

const port = +process.argv[2];

function report(message: { type: 'ready' } | { type: 'error'; message: string }) {
  if (process.send && process.connected) {
    process.send(message);
  }
}

startBeaconServer({ port }).then(
  (server) => {
    report({ type: 'ready' });
    server.closed.then(() => process.exit(0));
  },
  (err) => {
    report({ type: 'error', message: err?.message ?? `${err}` });
    process.exit(1);
  },
);
