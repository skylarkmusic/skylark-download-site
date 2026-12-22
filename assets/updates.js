const CHECK_INTERVAL_MS = 30 * 60 * 1000;

function versionParts(version) {
  // Old release metadata used a date component larger than Chrome permits.
  if (typeof version !== 'string' || !/^(?:0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){0,3}$/.test(version)) return null;
  return version.split('.').map(Number);
}

function isNewer(remote, installed) {
  for (let i = 0; i < 4; i++) {
    const difference = (remote[i] ?? 0) - (installed[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** Only a newer release from the configured distribution origin changes the UI. */
export function watchForUpdate(endpoint, installedVersion, onRelease) {
  const installed = versionParts(installedVersion);
  if (!installed) return;
  const source = new URL(endpoint);
  let active = false;

  async function check() {
    if (active) return;
    active = true;
    try {
      const response = await fetch(source, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      const release = await response.json();
      const remote = versionParts(release?.version);
      if (!remote) return;
      if (!isNewer(remote, installed)) {
        onRelease(null);
        return;
      }
      if (remote.some((part) => part > 65535) || typeof release.zip !== 'string') return;
      const zip = new URL(release.zip, source);
      if (zip.origin !== source.origin || zip.username || zip.password || !zip.pathname.endsWith('.zip')) return;
      zip.searchParams.set('v', release.version);
      onRelease({ version: release.version, zip: zip.href });
    } catch {
      // Network and metadata failures leave the existing notice unchanged.
    } finally {
      active = false;
    }
  }

  check();
  setInterval(check, CHECK_INTERVAL_MS);
}
