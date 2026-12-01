#!/usr/bin/env node
/**
 * DEXTER export preflight. READ-ONLY by design.
 *
 * Inspects an EXTRACTED original Floot native iOS Project zip. Does not touch
 * CocoaPods, sign an app, execute cap sync/copy, or write to the export.
 *
 * A passing result means ONLY "safe to inspect and prepare a native patch".
 * It is not approval to publish, sign, or modify Apple Photos.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const EXPECTED_APP_ID = 'app.floot.u7f273ff531794961b47bf464cf562250';
const REQUIRED_FILES = [
  'package.json',
  'capacitor.config.json',
  'ios/App/Podfile',
  'ios/App/App.xcodeproj/project.pbxproj',
  'ios/App/App/Info.plist',
  'ios/App/App/capacitor.config.json',
  'ios/App/App/public/index.html'
];
const SENSITIVE_NAME = /(^|\/)(\.env(\..*)?|[^/]+\.(p8|p12|mobileprovision|keystore|jks))$/i;

// Reject commented-out, CDATA-only or ambiguous privacy keys. Conservative
// read-only preflight: not a replacement for parsing the real plist in Xcode.
function hasActivePhotosUsageKey(plist) {
  if (!/<plist(?:\s|>)/.test(plist) || !/<dict>/.test(plist)) return false;
  const noComments = plist.replace(/<!--[\s\S]*?-->/g, '');
  if (noComments.includes('<!--') || noComments.includes('-->')) return false;
  const active = noComments.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  if (active.includes('<![CDATA[')) return false;
  const values = [...active.matchAll(
    /<key>\s*NSPhotoLibraryUsageDescription\s*<\/key>\s*<string>([^<]*)<\/string>/g
  )];
  return values.length === 1 && /\S/.test(values[0][1]);
}

// Every ancestor is checked with lstat before reading any bytes. Checking only
// the final file lets an untrusted export follow an ios/App or public symlink.
function safePath(root, relative, type = 'file') {
  const base = path.resolve(root);
  const rootStat = fs.lstatSync(base);
  assert.ok(rootStat.isDirectory() && !rootStat.isSymbolicLink(),
    'Export root must be a real directory');
  const segments = relative.split('/');
  assert.ok(segments.length && segments.every(s => s && s !== '.' && s !== '..'),
    'Unsafe export-relative path');
  let target = base;
  for (let i = 0; i < segments.length; i++) {
    target = path.join(target, segments[i]);
    const stat = fs.lstatSync(target);
    assert.ok(!stat.isSymbolicLink(), 'Symlink is not accepted in export: ' + relative);
    if (i < segments.length - 1 || type === 'directory')
      assert.ok(stat.isDirectory(), 'Expected a directory in export: ' + relative);
    else {
      assert.ok(stat.isFile(), 'Expected a regular file in export: ' + relative);
      assert.equal(stat.nlink, 1, 'Hardlinked required files are not accepted in export: ' + relative);
    }
  }
  return target;
}
function fileText(root, relative) {
  return fs.readFileSync(safePath(root, relative), 'utf8');
}

function collectWebFiles(root, maxFiles = 2000, maxBytes = 40 * 1024 * 1024) {
  const base = safePath(root, 'ios/App/App/public', 'directory');
  const files = [];
  let bytes = 0;
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
      const absolute = path.join(directory, entry.name);
      // The public payload is shipped to clients. Even hashing a known
      // signing/secret file here contradicts the name-only secret probe.
      // Reject before collecting or reading any payload file.
      assert.ok(!SENSITIVE_NAME.test(entry.name), 'Potential signing/secret file in packaged web payload');
      assert.ok(!entry.isSymbolicLink(), 'Web asset symlinks are not accepted');
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        files.push(absolute);
        assert.ok(files.length <= maxFiles, 'Unexpectedly large web file count');
        const stat = fs.lstatSync(absolute);
        assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Expected a regular web asset');
        // A regular-looking alias may reference signing material or a file
        // outside the export. Never fingerprint a multiply-linked inode.
        assert.equal(stat.nlink, 1, 'Hardlinked web assets are not accepted');
        bytes += stat.size;
        assert.ok(bytes <= maxBytes, 'Unexpectedly large packaged web payload');
      }
    }
  }
  walk(base);
  return files;
}

function digest(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

export function inspectFlootExport(root) {
  const exportRoot = path.resolve(root);
  const problems = [];
  const warnings = [];
  let rootConfig;
  let nativeConfig;
  const criticalDigests = {};
  for (const relative of REQUIRED_FILES) {
    try {
      criticalDigests[relative] = digest(fs.readFileSync(safePath(exportRoot, relative)));
    } catch {
      problems.push('Missing or non-regular required file: ' + relative);
    }
  }
  let packageName = null;
  try { packageName = JSON.parse(fileText(exportRoot, 'package.json')).name || null; }
  catch { problems.push('Cannot parse package.json'); }
  try { rootConfig = JSON.parse(fileText(exportRoot, 'capacitor.config.json')); }
  catch { problems.push('Cannot parse root Capacitor configuration'); }
  try { nativeConfig = JSON.parse(fileText(exportRoot, 'ios/App/App/capacitor.config.json')); }
  catch { problems.push('Cannot parse packaged native Capacitor configuration'); }

  const rootId = rootConfig?.appId || null;
  const nativeId = nativeConfig?.appId || null;
  if (rootId !== EXPECTED_APP_ID || nativeId !== EXPECTED_APP_ID)
    problems.push('DEXTER bundle identity mismatch; stop rather than modifying another iOS app');
  if (rootConfig && !rootConfig.webDir)
    warnings.push('Root capacitor.config.json has no webDir; inspect build layout manually');

  // A remote Capacitor server or external navigation can expose the native
  // bridge to code outside the inspected embedded bundle. Refuse such exports
  // before enabling PhotoKit. No network requests are made by this inspector.
  for (const [label, config] of [['root', rootConfig], ['native', nativeConfig]]) {
    if (!config || !Object.hasOwn(config, 'server')) continue;
    const server = config.server;
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      problems.push('Invalid Capacitor server configuration in ' + label + ' config');
      continue;
    }
    if (Object.hasOwn(server, 'url')) {
      problems.push('External or ambiguous Capacitor server.url in ' + label + ' config; embedded bundle cannot be trusted');
    }
    if (Object.hasOwn(server, 'allowNavigation') &&
        (!Array.isArray(server.allowNavigation) || server.allowNavigation.length !== 0)) {
      problems.push('External or ambiguous Capacitor allowNavigation in ' + label + ' config; native bridge must remain local');
    }
    if (Object.hasOwn(server, 'cleartext') && server.cleartext !== false) {
      problems.push('Unsafe or ambiguous Capacitor cleartext in ' + label + ' config');
    }
  }

  // Preserve the WebView storage origin: a changed scheme or hostname can
  // make the user's existing IndexedDB/localStorage appear empty even when
  // the native bundle identifier remains identical. Compare effective defaults
  // without rewriting either configuration.
  const localOrigins = [];
  for (const [label, config] of [['root', rootConfig], ['native', nativeConfig]]) {
    if (!config || typeof config !== 'object') continue;
    const server = Object.hasOwn(config, 'server') ? config.server : {};
    if (!server || typeof server !== 'object' || Array.isArray(server)) continue;
    const host = Object.hasOwn(server, 'hostname') ? server.hostname : 'localhost';
    const scheme = Object.hasOwn(server, 'iosScheme') ? server.iosScheme : 'capacitor';
    if (typeof host !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
        typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]*$/.test(scheme) ||
        ['http', 'https', 'file', 'data', 'javascript', 'blob', 'about'].includes(scheme)) {
      problems.push('Invalid or ambiguous local iOS storage origin in ' + label + ' config');
      continue;
    }
    localOrigins.push(scheme + '://' + host);
  }
  if (localOrigins.length === 2) {
    if (localOrigins[0] !== localOrigins[1])
      problems.push('Capacitor local iOS storage origin mismatch; preserve the existing user inventory');
    else if (localOrigins[0] !== 'capacitor://localhost')
      warnings.push('Custom local iOS storage origin; verify exact origin against previously installed build before integration');
  }

  // Capacitor's JSON IDs are not authoritative for what iOS signs: the Xcode
  // build settings can still target a DIFFERENT installed application.
  let xcodeBundleIds = [];
  try {
    const project = fileText(exportRoot, 'ios/App/App.xcodeproj/project.pbxproj');
    xcodeBundleIds = [...project.matchAll(/\bPRODUCT_BUNDLE_IDENTIFIER\s*=\s*(?:"([^"]+)"|([^;\s]+))\s*;/g)]
      .map(match => match[1] || match[2]);
    if (!xcodeBundleIds.length || xcodeBundleIds.some(id => id !== EXPECTED_APP_ID)) {
      problems.push('Xcode PRODUCT_BUNDLE_IDENTIFIER is missing or differs from the DEXTER app; stop');
    }
  } catch {
    problems.push('Cannot inspect Xcode bundle identity');
  }

  let platform = null;
  try {
    const podfile = fileText(exportRoot, 'ios/App/Podfile');
    platform = podfile.match(/platform\s+:ios,\s*['"]([^'"]+)['"]/)?.[1] || null;
    if (!platform) problems.push('Cannot establish iOS CocoaPods deployment target');
    else if (Number(platform) < 15.5)
      warnings.push('iOS deployment target below the bridge minimum 15.5; review before adjusting');
    if (!podfile.includes("target 'App' do")) problems.push('Unknown CocoaPods App target');
  } catch {
    problems.push('Cannot inspect CocoaPods Podfile');
  }

  let hasPhotoPermission = false;
  try {
    const plist = fileText(exportRoot, 'ios/App/App/Info.plist');
    hasPhotoPermission = hasActivePhotosUsageKey(plist);
    if (!hasPhotoPermission)
      problems.push('Missing readable NSPhotoLibraryUsageDescription; inspect plist before compiling');
  } catch {
    problems.push('Could not inspect iOS Info.plist as text; inspect binary plist manually');
  }

  let webFileCount = 0, webSha256 = null;
  const webMarkers = { plugin: false, pagination: false, selectionGuard: false,
    beginAssetScan: false, snapshotToken: false, endAssetScan: false };
  try {
    const files = collectWebFiles(exportRoot);
    webFileCount = files.length;
    const fingerprint = crypto.createHash('sha256');
    for (const name of files.sort()) {
      const rel = path.relative(exportRoot, name).replaceAll(path.sep, '/');
      const content = fs.readFileSync(name);
      fingerprint.update(rel).update('\0').update(digest(content)).update('\n');
      if (!/\.(js|html)$/i.test(name)) continue;
      const text = content.toString('utf8');
      if (text.includes('DexterPhotoKit')) webMarkers.plugin = true;
      if (text.includes('getAssetsPage')) webMarkers.pagination = true;
      // Legacy token-less pagination is not safe for full-library import.
      for (const marker of ['beginAssetScan', 'snapshotToken', 'endAssetScan']) {
        if (text.includes(marker)) webMarkers[marker] = true;
      }
      if (text.includes('Selecionaste') && text.includes('fotografias'))
        webMarkers.selectionGuard = true;
    }
    webSha256 = fingerprint.digest('hex');
    if (!webMarkers.plugin || !webMarkers.pagination || !webMarkers.selectionGuard)
      problems.push('Stale or unverified embedded web bundle: native bridge/selection guards absent');
    if (!webMarkers.beginAssetScan || !webMarkers.snapshotToken || !webMarkers.endAssetScan)
      problems.push('Stale or unverified embedded web bundle: native snapshot lifecycle markers absent');
  } catch (error) {
    problems.push('Cannot inspect packaged web payload: ' + (error instanceof Error ? error.message : 'unknown'));
  }

  let sensitiveFilesPresent = false;
  // Inspect names only, throughout the extracted export, not just its three
  // top-level directories. Never follow symlinks or read signing material.
  // Bound traversal and fail closed if coverage cannot be established.
  const maxSecretProbeEntries = 50000;
  const maxSecretProbeDepth = 32;
  let secretProbeEntries = 0;
  let secretProbeIncomplete = false;
  const pendingDirs = [{relative: '', depth: 0}];
  const markIncomplete = relative => {
    secretProbeIncomplete = true;
    // Do not disclose arbitrary nested paths in the report.
    const label = ['', 'ios', 'ios/App'].includes(relative)
      ? (relative || 'export root') : 'nested export directory';
    const message = 'Cannot safely inspect potential signing files in: ' + label;
    if (!problems.includes(message)) problems.push(message);
  };
  while (pendingDirs.length && secretProbeEntries < maxSecretProbeEntries) {
    const {relative, depth} = pendingDirs.pop();
    let handle;
    try {
      let dir;
      if (!relative) {
        const stat = fs.lstatSync(exportRoot);
        assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
        dir = exportRoot;
      } else {
        dir = safePath(exportRoot, relative, 'directory');
      }
      handle = fs.opendirSync(dir);
      for (let item; (item = handle.readSync()) !== null;) {
        if (++secretProbeEntries > maxSecretProbeEntries) {
          markIncomplete(relative);
          break;
        }
        const name = relative ? relative + '/' + item.name : item.name;
        if (SENSITIVE_NAME.test(name)) sensitiveFilesPresent = true;
        if (item.isSymbolicLink()) {
          markIncomplete(name);
        } else if (item.isDirectory()) {
          if (depth >= maxSecretProbeDepth) markIncomplete(name);
          else pendingDirs.push({relative: name, depth: depth + 1});
        } else if (!item.isFile()) {
          markIncomplete(name);
        }
      }
    } catch {
      markIncomplete(relative);
    } finally {
      if (handle) handle.closeSync();
    }
  }
  if (pendingDirs.length) markIncomplete('');
  if (sensitiveFilesPresent)
    warnings.push('Potential signing/secret files detected: keep whole export private; do not publish it in GitHub');

  return {
    schemaVersion: 1, inspector: 'read-only-floot-export', expectedAppId: EXPECTED_APP_ID,
    rootAppId: rootId, nativeAppId: nativeId, xcodeBundleIds, packageName, iosPlatform: platform,
    hasPhotoPermission, webFileCount, webSha256, webMarkers,
    criticalDigests, sensitiveFilesPresent, secretProbeIncomplete,
    status: problems.length ? 'BLOCKED' : 'REVIEW_REQUIRED',
    problems, warnings,
    signed: false, deviceTested: false, safeToShip: false
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/inspect-floot-export.mjs <extracted-floot-native-project-directory>');
    process.exitCode = 2;
  } else {
    const result = inspectFlootExport(process.argv[2]);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'REVIEW_REQUIRED') process.exitCode = 2;
  }
}
