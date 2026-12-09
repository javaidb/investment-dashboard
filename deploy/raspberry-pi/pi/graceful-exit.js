/**
 * Preloaded by the systemd unit:  node -r .../graceful-exit.js index.js
 *
 * holdings-cache and pnl-cache flush their pending writes in a
 * process.on('exit') handler. A bare SIGTERM (systemctl stop, reboot,
 * shutdown) kills Node without emitting 'exit', so the last debounced writes
 * would be lost. Turning the signal into process.exit() runs those handlers.
 */
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => {
    console.log(`Received ${signal} - flushing caches and exiting`);
    process.exit(0);
  });
}
