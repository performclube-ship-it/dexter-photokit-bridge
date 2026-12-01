import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {inspectFlootExport} from '../scripts/inspect-floot-export.mjs';

const expected = 'app.floot.u7f273ff531794961b47bf464cf562250';
function setup(t, {nativeId = expected, web = true} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dexter-export-inspect-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const write=(name,content)=>{
    const location=path.join(dir,name);
    fs.mkdirSync(path.dirname(location),{recursive:true});
    fs.writeFileSync(location,typeof content==='string'?content:JSON.stringify(content));
  };
  write('package.json',{name:'floot-real-dexter',private:true});
  write('capacitor.config.json',{appId:expected,webDir:'www'});
  write('ios/App/App/capacitor.config.json',{appId:nativeId,packageClassList:['AppPlugin']});
  write('ios/App/Podfile',"platform :ios, '15.5'\ntarget 'App' do\nend\n");
  write('ios/App/App.xcodeproj/project.pbxproj','PRODUCT_BUNDLE_IDENTIFIER = '+expected+';');
  write('ios/App/App/Info.plist','<plist><dict><key>NSPhotoLibraryUsageDescription</key><string>Access photos</string></dict></plist>');
  write('ios/App/App/public/index.html','<!doctype html><html><body><script src="bundle.js"></script></body></html>');
  write('ios/App/App/public/bundle.js', web ?
    'const name="DexterPhotoKit";const fn="getAssetsPage";const lifecycle=["beginAssetScan","snapshotToken","endAssetScan"];throw Error("Selecionaste mais de 10 fotografias");' :
    'console.log("outdated build")');
  return {dir,write};
}
const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

test('accepts only as a REVIEW REQUIRED preflight; no signing or device claims', t=>{
  const {dir}=setup(t);
  const watched=path.join(dir,'ios/App/App/public/bundle.js');
  const before=sha(fs.readFileSync(watched));
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.deepEqual(result.problems,[]);
  assert.equal(result.rootAppId,expected);
  assert.equal(result.nativeAppId,expected);
  assert.equal(result.safeToShip,false);
  assert.equal(result.deviceTested,false);
  assert.equal(sha(fs.readFileSync(watched)),before,'inspector must not alter app web payload');
});
test('refuses to touch another bundle id',t=>{
  const {dir}=setup(t,{nativeId:'com.other.app'});
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/bundle identity mismatch/);
});
test('refuses stale compiled web bundle even with correct native app id',t=>{
  const {dir}=setup(t,{web:false});
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.deepEqual(result.webMarkers,{plugin:false,pagination:false,selectionGuard:false,beginAssetScan:false,snapshotToken:false,endAssetScan:false});
});
test('refuses incomplete or unrecognized original project archive',t=>{
  const {dir}=setup(t);
  fs.rmSync(path.join(dir,'ios/App/App/Info.plist'));
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/Info\.plist|NSPhotoLibraryUsageDescription/);
});
test('does not disclose contents of signing files',t=>{
  const {dir,write}=setup(t);
  write('ios/App/release.p8','VERY_PRIVATE_SIGNING_CONTENT');
  const result=inspectFlootExport(dir);
  assert.equal(result.sensitiveFilesPresent,true);
  assert.equal(JSON.stringify(result).includes('VERY_PRIVATE_SIGNING_CONTENT'),false);
  assert.equal(result.status,'REVIEW_REQUIRED');
});
test('rejects symlinks in web directory',t=>{
  const {dir}=setup(t);
  fs.symlinkSync('/etc/hosts',path.join(dir,'ios/App/App/public/linked.js'));
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/symlinks/);
});


test('blocks a different Xcode bundle identifier even if both Capacitor IDs match', t => {
  const {dir,write} = setup(t);
  write('ios/App/App.xcodeproj/project.pbxproj',
    'PRODUCT_BUNDLE_IDENTIFIER = com.unrelated.photos;');
  const result = inspectFlootExport(dir);
  assert.equal(result.rootAppId, expected);
  assert.equal(result.nativeAppId, expected);
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.problems.join(' '), /Xcode PRODUCT_BUNDLE_IDENTIFIER/);
});

test('blocks Xcode builds with mixed identities or without an explicit app identity', t => {
  const {dir,write} = setup(t);
  write('ios/App/App.xcodeproj/project.pbxproj',
    'PRODUCT_BUNDLE_IDENTIFIER = '+expected+';\nPRODUCT_BUNDLE_IDENTIFIER = other.app;');
  assert.equal(inspectFlootExport(dir).status, 'BLOCKED');
  write('ios/App/App.xcodeproj/project.pbxproj', 'SWIFT_VERSION = 5.0;');
  assert.equal(inspectFlootExport(dir).status, 'BLOCKED');
});

test('blocks Photos permission keys that exist only in XML comments or CDATA', t => {
  const {dir, write} = setup(t);
  write('ios/App/App/Info.plist',
    '<plist><dict><!-- <key>NSPhotoLibraryUsageDescription</key><string>Access</string> --></dict></plist>');
  let result = inspectFlootExport(dir);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.hasPhotoPermission, false);
  write('ios/App/App/Info.plist',
    '<plist><dict><key>Example</key><string><![CDATA[<key>NSPhotoLibraryUsageDescription</key><string>Fake</string>]]></string></dict></plist>');
  result = inspectFlootExport(dir);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.hasPhotoPermission, false);
});

test('blocks ambiguous duplicate Photos permission keys and unterminated XML comments', t => {
  const {dir, write} = setup(t);
  const key = '<key>NSPhotoLibraryUsageDescription</key><string>Access photos</string>';
  write('ios/App/App/Info.plist', '<plist><dict>'+key+key+'</dict></plist>');
  assert.equal(inspectFlootExport(dir).status, 'BLOCKED');
  write('ios/App/App/Info.plist', '<plist><dict>'+key+'<!-- unterminated</dict></plist>');
  assert.equal(inspectFlootExport(dir).status, 'BLOCKED');
});

test('allows an active explanation even if an obsolete version was commented out', t => {
  const {dir, write} = setup(t);
  write('ios/App/App/Info.plist',
    '<plist><dict><!-- <key>NSPhotoLibraryUsageDescription</key><string>Old</string> --><key>NSPhotoLibraryUsageDescription</key><string>Acesso às fotografias</string></dict></plist>');
  const result = inspectFlootExport(dir);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.hasPhotoPermission, true);
});

test('rejects an empty Photos permission explanation', t => {
  const {dir,write} = setup(t);
  write('ios/App/App/Info.plist',
    '<plist><dict><key>NSPhotoLibraryUsageDescription</key><string>   </string></dict></plist>');
  const result = inspectFlootExport(dir);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.hasPhotoPermission, false);
});

test('does not follow an iOS ancestor symlink even when the file itself is regular', t => {
  const {dir} = setup(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(),'dexter-foreign-native-'));
  t.after(() => fs.rmSync(outside,{force:true,recursive:true}));
  const nativePath=path.join(dir,'ios/App');
  fs.renameSync(nativePath,path.join(outside,'App'));
  fs.symlinkSync(path.join(outside,'App'),nativePath,'dir');
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/Symlink|non-regular|Cannot inspect/);
  assert.equal(result.safeToShip,false);
});

test('does not scan the packaged web bundle through a directory symlink', t => {
  const {dir}=setup(t);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'dexter-foreign-web-'));
  t.after(() => fs.rmSync(outside,{force:true,recursive:true}));
  const publicPath=path.join(dir,'ios/App/App/public');
  fs.renameSync(publicPath,path.join(outside,'public'));
  fs.symlinkSync(path.join(outside,'public'),publicPath,'dir');
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/Symlink/);
  assert.equal(result.webFileCount,0);
});


test('secret-name probe never enumerates a substituted ios/App directory', t => {
  const {dir}=setup(t);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'dexter-foreign-signing-'));
  t.after(()=>fs.rmSync(outside,{force:true,recursive:true}));
  fs.writeFileSync(path.join(outside,'foreign-private.p8'),'not part of the export');
  fs.rmSync(path.join(dir,'ios/App'),{recursive:true,force:true});
  fs.symlinkSync(outside,path.join(dir,'ios/App'),'dir');
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.sensitiveFilesPresent,false,'must not enumerate foreign signing filenames');
  assert.match(result.problems.join(' '),/Cannot safely inspect potential signing files in: ios\/App/);
});

test('secret-name probe never enumerates a symlinked export root', t => {
  const {dir,write}=setup(t);
  write('foreign-private.p8','not part of the requested export root');
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'dexter-root-link-'));
  t.after(()=>fs.rmSync(parent,{force:true,recursive:true}));
  const linked=path.join(parent,'export');
  fs.symlinkSync(dir,linked,'dir');
  const result=inspectFlootExport(linked);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.sensitiveFilesPresent,false);
  assert.equal(result.webFileCount,0);
});

test('missing export yields a blocked verdict instead of throwing during secret probe', t => {
  const {dir}=setup(t);
  const result=inspectFlootExport(path.join(dir,'absent'));
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.sensitiveFilesPresent,false);
  assert.equal(result.safeToShip,false);
});


test('blocks legacy token-less native pagination even when prior UI markers pass', t => {
  const {dir,write}=setup(t);
  write('ios/App/App/public/bundle.js', 'DexterPhotoKit getAssetsPage Selecionaste fotografias');
  const result=inspectFlootExport(dir);
  assert.equal(result.webMarkers.plugin,true);
  assert.equal(result.webMarkers.pagination,true);
  assert.equal(result.webMarkers.selectionGuard,true);
  assert.equal(result.status,'BLOCKED');
  assert.match(result.problems.join(' '),/snapshot lifecycle/);
});

for (const missing of ['beginAssetScan','snapshotToken','endAssetScan']) {
  test('blocks incomplete native snapshot lifecycle: '+missing, t => {
    const {dir,write}=setup(t);
    const markers=['beginAssetScan','snapshotToken','endAssetScan'].filter(x=>x!==missing);
    write('ios/App/App/public/bundle.js', 'DexterPhotoKit getAssetsPage Selecionaste fotografias '+markers.join(' '));
    const result=inspectFlootExport(dir);
    assert.equal(result.webMarkers[missing],false);
    assert.equal(result.status,'BLOCKED');
    assert.equal(result.safeToShip,false);
  });
}


// The checked web assets cannot establish what code actually drives PhotoKit
// if Capacitor is configured to load another server or allow external pages.
for (const configPath of ['capacitor.config.json','ios/App/App/capacitor.config.json']) {
  test('blocks remote or ambiguous server URL in '+configPath, t=>{
    const {dir,write}=setup(t);
    for (const url of ['https://example.invalid','http://localhost:5173','',null]) {
      write(configPath,{appId:expected,webDir:'www',server:{url}});
      const result=inspectFlootExport(dir);
      assert.equal(result.status,'BLOCKED');
      assert.match(result.problems.join(' '),/server\.url/);
      assert.equal(result.safeToShip,false);
    }
  });
  test('blocks external navigation and malformed server settings in '+configPath, t=>{
    const {dir,write}=setup(t);
    for (const server of [{allowNavigation:['*']},{allowNavigation:['example.invalid']},{allowNavigation:'example.invalid'},{allowNavigation:null},{cleartext:true},null,[]]) {
      write(configPath,{appId:expected,webDir:'www',server});
      const result=inspectFlootExport(dir);
      assert.equal(result.status,'BLOCKED');
      assert.match(result.problems.join(' '),/allowNavigation|cleartext|server configuration/);
    }
  });
}
test('allows a strictly local Capacitor server configuration only for manual review',t=>{
  const {dir,write}=setup(t);
  const config={appId:expected,webDir:'www',server:{hostname:'localhost',iosScheme:'capacitor',cleartext:false,allowNavigation:[]}};
  write('capacitor.config.json',config);
  write('ios/App/App/capacitor.config.json',config);
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.safeToShip,false);
});

test('blocks mismatched local storage hostname or iOS scheme despite identical app IDs',t=>{
  const {dir,write}=setup(t);
  for (const server of [{hostname:'dexter.local'},{iosScheme:'dexter'}]) {
    write('ios/App/App/capacitor.config.json',{appId:expected,server});
    const result=inspectFlootExport(dir);
    assert.equal(result.status,'BLOCKED');
    assert.match(result.problems.join(' '),/storage origin mismatch/);
    assert.equal(result.safeToShip,false);
  }
});
test('treats omitted and explicit Capacitor origin defaults as equivalent',t=>{
  const {dir,write}=setup(t);
  write('ios/App/App/capacitor.config.json',{appId:expected,server:{hostname:'localhost',iosScheme:'capacitor'}});
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.safeToShip,false);
});
test('blocks malformed or unsupported iOS storage origins in either config',t=>{
  const {dir,write}=setup(t);
  for (const configPath of ['capacitor.config.json','ios/App/App/capacitor.config.json']) {
    for (const server of [{hostname:null},{hostname:''},{hostname:'other/path'},{iosScheme:null},{iosScheme:'https'},{iosScheme:'file'},{iosScheme:'CAPACITOR'}]) {
      write(configPath,{appId:expected,server});
      const result=inspectFlootExport(dir);
      assert.equal(result.status,'BLOCKED');
      assert.match(result.problems.join(' '),/Invalid or ambiguous local iOS storage origin/);
    }
    write(configPath,{appId:expected});
  }
});
test('requires prior-build origin verification even when both custom origins agree',t=>{
  const {dir,write}=setup(t);
  for (const configPath of ['capacitor.config.json','ios/App/App/capacitor.config.json']) {
    write(configPath,{appId:expected,server:{hostname:'dexter.local',iosScheme:'dexter'}});
  }
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.match(result.warnings.join(' '),/verify exact origin against previously installed build/);
  assert.equal(result.safeToShip,false);
});

test('detects deeply nested signing and environment files without reading or disclosing their names',t=>{
  const {dir,write}=setup(t);
  write('ios/App/App/signing/private-nested.p12','NESTED_SECRET_CONTENT');
  write('config/private/.env.production','NESTED_ENV_CONTENT');
  const result=inspectFlootExport(dir);
  assert.equal(result.sensitiveFilesPresent,true);
  assert.equal(result.secretProbeIncomplete,false);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.safeToShip,false);
  for(const secret of ['private-nested.p12','NESTED_SECRET_CONTENT','NESTED_ENV_CONTENT','.env.production'])
    assert.equal(JSON.stringify(result).includes(secret),false);
});
test('does not follow a nested directory symlink to foreign signing material',t=>{
  const {dir}=setup(t);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'dexter-foreign-nested-'));
  t.after(()=>fs.rmSync(outside,{force:true,recursive:true}));
  fs.writeFileSync(path.join(outside,'foreign-secret.p12'),'foreign');
  fs.symlinkSync(outside,path.join(dir,'ios/App/App/private-link'),'dir');
  const result=inspectFlootExport(dir);
  assert.equal(result.sensitiveFilesPresent,false);
  assert.equal(result.secretProbeIncomplete,true);
  assert.equal(result.status,'BLOCKED');
  assert.equal(JSON.stringify(result).includes('private-link'),false);
});
test('fails closed rather than silently skipping signing files beyond the traversal depth',t=>{
  const {dir,write}=setup(t);
  write('nested/'+Array(34).fill('sub').join('/')+'/private.p12','secret');
  const result=inspectFlootExport(dir);
  assert.equal(result.secretProbeIncomplete,true);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.safeToShip,false);
});

test('blocks signing material in the public web bundle before any payload content is read',t=>{
  const {dir,write}=setup(t);
  const relative='ios/App/App/public/assets/private-release.p12';
  write(relative,'DO_NOT_READ_SIGNING_CONTENT');
  const secret=path.join(dir,relative);
  const read=fs.readFileSync;
  const observed=[];
  t.mock.method(fs,'readFileSync',function(name,...args){
    observed.push(name);
    return read.call(fs,name,...args);
  });
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.sensitiveFilesPresent,true);
  assert.equal(result.webSha256,null);
  assert.equal(result.webFileCount,0);
  assert.equal(observed.includes(secret),false);
  assert.match(result.problems.join(' '),/Potential signing\/secret file in packaged web payload/);
  assert.equal(JSON.stringify(result).includes('private-release.p12'),false);
});
test('blocks secret-named directories in packaged web payload without reading their children',t=>{
  const {dir,write}=setup(t);
  const relative='ios/App/App/public/assets/.env.production/config.js';
  write(relative,'DO_NOT_READ_ENV_CONTENT');
  const secret=path.join(dir,relative);
  const read=fs.readFileSync;
  const observed=[];
  t.mock.method(fs,'readFileSync',function(name,...args){
    observed.push(name);
    return read.call(fs,name,...args);
  });
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.sensitiveFilesPresent,true);
  assert.equal(result.webSha256,null);
  assert.equal(observed.includes(secret),false);
  assert.equal(JSON.stringify(result).includes('.env.production'),false);
});

test('refuses a hardlinked web asset alias without reading its contents',t=>{
  const {dir,write}=setup(t);
  write('ios/App/private.p12','DO_NOT_READ_HARDLINKED_SIGNING_MATERIAL');
  const alias=path.join(dir,'ios/App/App/public/innocent.js');
  const original=path.join(dir,'ios/App/private.p12');
  fs.linkSync(original,alias);
  const read=fs.readFileSync;
  const observed=[];
  t.mock.method(fs,'readFileSync',function(name,...args){
    observed.push(name);
    return read.call(fs,name,...args);
  });
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.webSha256,null);
  assert.equal(result.webFileCount,0);
  assert.equal(observed.includes(alias),false);
  assert.equal(observed.includes(original),false);
  assert.equal(result.sensitiveFilesPresent,true);
  assert.match(result.problems.join(' '),/Hardlinked web assets/);
});

test('refuses hardlinked required files before reading or hashing them',t=>{
  const {dir,write}=setup(t);
  const required=path.join(dir,'ios/App/App/public/index.html');
  write('ios/App/private.p8','DO_NOT_READ_REQUIRED_ALIAS');
  const original=path.join(dir,'ios/App/private.p8');
  fs.unlinkSync(required);
  fs.linkSync(original,required);
  const read=fs.readFileSync;
  const observed=[];
  t.mock.method(fs,'readFileSync',function(name,...args){
    observed.push(name);
    return read.call(fs,name,...args);
  });
  const result=inspectFlootExport(dir);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.webSha256,null);
  assert.equal(Object.hasOwn(result.criticalDigests,'ios/App/App/public/index.html'),false);
  assert.equal(observed.includes(required),false);
  assert.equal(observed.includes(original),false);
  assert.match(result.problems.join(' '),/Hardlinked web assets/);
});
