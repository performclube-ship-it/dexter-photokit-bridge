import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const swift = fs.readFileSync(new URL('../ios/Plugin/DexterPhotoKitPlugin.swift', import.meta.url), 'utf8');
const guard = 'guard !self.pilotReadInvalidated(call, revision: revision) else { return }';
function body(name) {
  const start = swift.indexOf('    @objc func ' + name + '(');
  assert.ok(start >= 0);
  const end = swift.indexOf('    @objc func ', start + 10);
  return swift.slice(start, end < 0 ? undefined : end);
}

test('pilot observer fence checks permission and observed library revision', () => {
  const helper = swift.slice(swift.indexOf('    private func pilotReadInvalidated('), swift.indexOf('    private func acquirePilotPreview('));
  assert.match(helper, /guard !permissionRevoked\(call\) else \{ return true \}/);
  assert.match(helper, /scanStateQueue\.sync \{ libraryRevision == revision \}/);
  assert.match(helper, /"LIBRARY_CHANGED"/);
  assert.match(swift, /libraryRevision &\+= 1/);
});

for (const [name, finalKey] of [['getPilotPreviews', 'previews'], ['classifyPilotAssets', 'results']]) {
  test(name + ' rejects observed changes before fetching, requesting, processing or resolving pixels', () => {
    const s = body(name);
    const marks = [
      'let revision = self.scanStateQueue.sync { self.libraryRevision }',
      guard,
      'let fetched = self.fetchAssetsByID(ids)',
      guard,
      'for id in ids {',
      guard,
      'manager.requestImage(',
      guard,
      name === 'getPilotPreviews' ? 'image.preparingThumbnail' : 'localImage.preparingThumbnail',
      guard,
      'call.resolve(["' + finalKey + '":'
    ];
    let position = -1;
    for (const mark of marks) {
      position = s.indexOf(mark, position + 1);
      assert.ok(position >= 0, 'missing or misplaced guard: ' + mark);
    }
    assert.match(s, /defer \{ self\.releasePilotPreview\(\) \}/);
  });
}
