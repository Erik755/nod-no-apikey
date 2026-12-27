import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { shell, systemPreferences } from 'electron';

export function createPermissionsChecker({ profileRoot, currentVersion, gitCommit = '' }) {
  const versionFile = join(profileRoot, 'last-run-version.json');
  let cached = null;

  async function check({ force = false } = {}) {
    if (cached && !force) return cached;
    let previousVersion = null;
    try {
      const saved = JSON.parse(await readFile(versionFile, 'utf8'));
      if (typeof saved?.version === 'string' && saved.version.trim()) {
        previousVersion = saved.version.trim();
      }
    } catch {}

    const updated = Boolean(previousVersion && previousVersion !== currentVersion);
    let accessibility = true;
    let screenRecording = true;

    if (process.platform === 'darwin') {
      try {
        accessibility = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
      } catch {
        accessibility = false;
      }
      try {
        screenRecording = systemPreferences.getMediaAccessStatus('screen') === 'granted';
      } catch {
        screenRecording = false;
      }
    }

    const needsCheck =
      process.platform === 'darwin' && (!accessibility || !screenRecording);

    cached = {
      platform: process.platform,
      currentVersion,
      previousVersion,
      updated,
      accessibility,
      screenRecording,
      needsCheck,
      checkedAt: new Date().toISOString(),
    };

    try {
      await mkdir(dirname(versionFile), { recursive: true, mode: 0o700 });
      await writeFile(
        versionFile,
        `${JSON.stringify({ version: currentVersion, commit: gitCommit, updatedAt: cached.checkedAt }, null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch {}

    return cached;
  }

  async function openSettings(which) {
    if (process.platform !== 'darwin') return false;
    if (which === 'accessibility') {
      try {
        systemPreferences.isTrustedAccessibilityClient(true);
      } catch {}
      await shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      );
      return true;
    }
    if (which === 'screen') {
      await shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      );
      return true;
    }
    return false;
  }

  return { check, openSettings };
}
