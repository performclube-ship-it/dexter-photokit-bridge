import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const swift = fs.readFileSync(new URL('../ios/Plugin/DexterPhotoKitPlugin.swift', import.meta.url), 'utf8');

test('PhotoKit callback result boxes serialize concurrent access', (t) => {
  const marker = '// Both callbacks may execute on different queues. Protect the values explicitly.';
  const i = swift.indexOf(marker);
  assert.ok(i >= 0);
  const boxes = swift.slice(i).split("// Keep the declaration compatible with Floot's native plugin discovery.")[0];
  assert.equal((boxes.match(/private let lock = NSLock\(\)/g) ?? []).length, 2);
  assert.equal((boxes.match(/defer \{ lock.unlock\(\) \}/g) ?? []).length, 4);
  const version = spawnSync('swiftc', ['--version'], { encoding: 'utf8' });
  if (version.error?.code === 'ENOENT') {
    t.skip('swiftc unavailable; run on native CI');
    return;
  }
  assert.equal(version.status, 0, version.stderr);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexter-callback-'));
  try {
    const input = path.join(dir, 'main.swift');
    const output = path.join(dir, 'check');
    fs.writeFileSync(input, 'import Foundation\n' + boxes + `
private let submission = AlbumMutationSubmissionBox()
private let album = AlbumIdentifierBox()
precondition(!submission.didSubmit && album.value == nil)
DispatchQueue.concurrentPerform(iterations: 10000) { i in
    if i.isMultiple(of: 2) {
        submission.didSubmit = true
        album.value = "album-id"
    } else {
        _ = submission.didSubmit
        let id = album.value
        precondition(id == nil || id == "album-id")
    }
}
precondition(submission.didSubmit && album.value == "album-id")
print("PASS: initial empty result, 10000 concurrent read/write iterations, verified final values")
`);
    const compile = spawnSync('swiftc', ['-swift-version', '6', '-strict-concurrency=complete', input, '-o', output], { encoding: 'utf8', timeout: 60000 });
    assert.equal(compile.status, 0, compile.stderr || String(compile.error));
    const run = spawnSync(output, [], { encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, run.stderr || String(run.error));
    assert.match(run.stdout, /PASS: initial empty result, 10000 concurrent read\/write iterations, verified final values/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
