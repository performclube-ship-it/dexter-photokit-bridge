import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
const swift = fs.readFileSync(new URL('../ios/Plugin/DexterPhotoKitPlugin.swift', import.meta.url), 'utf8');
const block = (start,end) => swift.split(start)[1]?.split(end)[0] ?? '';
const before=(s,a,b)=>{assert.ok(s.includes(a),'missing '+a);assert.ok(s.includes(b),'missing '+b);assert.ok(s.indexOf(a)<s.lastIndexOf(b),a+' must precede '+b);};
test('native read-only gate remains closed for both mutation methods',()=>{
assert.match(swift,/private let albumWritesEnabled = false/);
const gate=block('private func acquireAlbumMutation','private func releaseAlbumMutation');
before(gate,'guard albumWritesEnabled else','albumMutationQueue.sync');
for(const [a,b] of [['createAlbum','isAlbumWritable'],['addExistingAssets','verifyAlbumMembership']]){
const s=block('@objc func '+a,'@objc func '+b);
before(s,'guard acquireAlbumMutation(call) else { return }','self.photoLibrary.performChanges({');
}
assert.match(block('@objc func isAlbumWritable','@objc func areAssetsAccessible'),/guard albumWritesEnabled else\s*\{\s*call.resolve\(\["writable": false\]\)/);
});
test('authorization rechecked inside each queued write and result not returned on revocation',()=>{
for(const [a,b,mutation] of [['createAlbum','isAlbumWritable','PHAssetCollectionChangeRequest.creationRequestForAssetCollection'],['addExistingAssets','verifyAlbumMembership','request.addAssets(toAdd as NSArray)']]){
const s=block('@objc func '+a,'@objc func '+b);
const tx=s.split('self.photoLibrary.performChanges({')[1]?.split('}, completionHandler:')[0]??'';
before(tx,'guard PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized else { return }',mutation);
assert.ok(!tx.includes('call.reject('));
const completion=s.split('}, completionHandler:')[1]??'';
before(completion,'guard !self.permissionRevoked(call) else { return }','call.resolve(');
}
});
test('empty queued add cannot claim success',()=>{
const s=block('@objc func addExistingAssets','@objc func verifyAlbumMembership');
before(s,'request.addAssets(toAdd as NSArray)','submitted.didSubmit = true');
before(s,'guard submitted.didSubmit else','let presentAfter =');
before(s,'"ALBUM_ADD_NOT_SUBMITTED"','let presentAfter =');
});
test('expanded snapshot and latest opening preserved',()=>{
const s=block('@objc func beginAssetScan','@objc func endAssetScan');
before(s,'let opening = reserveScanOpening()','let fetched = PHAsset.fetchAssets');
before(s,'let fetched = PHAsset.fetchAssets','guard self.acceptScanOpening(opening, assets: fetched)');
before(s,'if self.permissionRevoked(call)','call.resolve(["snapshotToken"');
assert.match(s,/all-nonhidden-sources-v2/);
assert.match(swift,/latestScanOpening == opening.token,\s*libraryRevision == opening.revision/);
assert.match(swift,/options.includeAllBurstAssets = true/);
assert.match(swift,/options.includeHiddenAssets = false/);
});
test('no asset copying or deleting API, thirteen registered methods',()=>{
for(const api of ['PHAssetChangeRequest','PHAssetCreationRequest','deleteAssets(','removeAssets(','savePhoto('])assert.ok(!swift.includes(api),api);
assert.equal((swift.match(/CAPPluginMethod\(name:/g)||[]).length,13);
});
