import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const swift = fs.readFileSync(new URL('../ios/Plugin/DexterPhotoKitPlugin.swift', import.meta.url), 'utf8');
// Source contracts, not device authorization simulations. Xcode CI compiles the
// actual implementation separately; real revoke/restore testing is still needed.
function section(start, end) {
  const a = swift.indexOf(start);
  const b = swift.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, 'missing Swift section: ' + start);
  return swift.slice(a, b);
}
test('observed permission loss drops the retained fetch and advances its revision under the scan lock', () => {
  const body = section('private func invalidateScansForPermissionLoss()', 'private func hasFullAccess');
  assert.match(body, /scanStateQueue\.sync\s*\{\s*libraryRevision &\+= 1\s*activeScan = nil\s*\}/);
});
test('both synchronous and asynchronous permission guards invalidate before rejection', () => {
  for (const [start,end] of [['private func hasFullAccess','private func permissionRevoked'],['private func permissionRevoked','private func acquireAlbumMutation']]) {
    const body = section(start,end);
    assert.match(body, /guard PHPhotoLibrary\.authorizationStatus\(for: \.readWrite\) == \.authorized else \{\s*invalidateScansForPermissionLoss\(\)\s*call\.reject/);
  }
});
test('permission queries and authorization callbacks retire old sessions when full access is absent', () => {
  const query = section('@objc func authorizationStatus','@objc func requestAuthorization');
  const request = section('@objc func requestAuthorization','@objc func beginAssetScan');
  assert.match(query,/if current != \.authorized \{ invalidateScansForPermissionLoss\(\) \}/);
  assert.match(request,/if current != \.authorized \{ invalidateScansForPermissionLoss\(\) \}/);
  assert.match(request,/if status != \.authorized \{ self\.invalidateScansForPermissionLoss\(\) \}/);
});
test('an in-flight scan cannot publish a token across an observed permission loss revision', () => {
  const body = section('@objc func beginAssetScan','@objc func endAssetScan');
  assert.match(body,/startingRevision = self\.scanStateQueue\.sync \{ self\.libraryRevision \}/);
  assert.match(body,/guard self\.libraryRevision == startingRevision else \{ return false \}/);
  assert.match(body,/guard !self\.permissionRevoked\(call\) else \{ return \}\s*call\.resolve\(\["snapshotToken"/);
});
