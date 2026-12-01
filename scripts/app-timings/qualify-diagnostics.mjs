// Local only. Uses the Worker validator from a checkout of its exact revision.
// Nothing here posts a sample or reads runner configuration.
import assert from 'node:assert/strict';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from '@playwright/test';
import {createRequire} from 'node:module';
import {fixture, sdk} from '../../runtime/packages/sdk/scripts/application-release-fixture.mjs';
import {buildApplicationAssets} from '../../runtime/packages/sdk/scripts/build-application-assets.mjs';
import {instrumentDiagnostics} from './diagnostics.mjs';
import {result} from './results.mjs';

const {build} = createRequire(join(sdk, 'package.json'))('esbuild');
const {timingSample} = await import(pathToFileURL(resolve(process.argv[2])).href);
const origin = 'http://127.0.0.1:18764';
async function packagedBundle(environment) {
  const release = fixture(environment);
  try {
    buildApplicationAssets(release.input, {sdkDirectory:release.dir});
    const bundle = await build({entryPoints:[join(import.meta.dirname, 'diagnostic-fixture.mjs')],
      bundle:true, write:false, format:'iife', globalName:'fixture', plugins:[{
        name:'packaged-sdk', setup(b) {
          b.onResolve({filter:/^\.\/packaged-trust\.js$/}, args =>
            args.resolveDir === join(sdk,'src/application') ? {path:join(release.dir,'dist/application/packaged-trust.js')} : undefined);
        },
      }]});
    return bundle.outputFiles[0].text;
  } finally { release.cleanup(); }
}

const browser = await chromium.launch();
async function openPage(bundle, enabled, allowedOrigin = origin) {
  const page = await browser.newPage({serviceWorkers:'block'});
  await page.route('**/*', route => route.request().url() === origin + '/'
    ? route.fulfill({contentType:'text/html', body:'<!doctype html><title>Fixture</title>'}) : route.abort());
  await instrumentDiagnostics(page, allowedOrigin, enabled);
  await page.goto(origin);
  await page.addScriptTag({content:bundle});
  return page;
}

try {
  const production = await packagedBundle('production');
  for (const [bundle, enabled, allowedOrigin] of [
    [production, false, origin],
    [production, true, 'http://127.0.0.1:18765'],
    [await packagedBundle('staging'), true, origin],
    [await packagedBundle('lab'), true, origin],
  ]) {
    const page = await openPage(bundle, enabled, allowedOrigin);
    const {outcome} = await page.evaluate(() => window.fixture.upload('quick-unknown'));
    assert.equal(outcome, 'outcome_unknown');
    assert.deepEqual(await page.evaluate(() => window.readSdkTimingDiagnostics?.() ?? []), []);
    await page.close();
  }
  await Promise.all(['stalled', 'progressing-unknown', 'completed'].map(async scenario => {
    const page = await openPage(production, true);
    const start = performance.now();
    const {outcome, firstRecords} = await page.evaluate(scenario => window.fixture.upload(scenario), scenario);
    const duration = Math.round(performance.now() - start);
    assert.equal(outcome, {stalled:'upload_stalled', 'progressing-unknown':'outcome_unknown', completed:'completed'}[scenario]);
    const diagnostics = await page.evaluate(() => window.readSdkTimingDiagnostics());
    assert.equal(diagnostics.length, scenario === 'completed' ? 0 : 1);
    if (diagnostics.length) {
      assert.equal(diagnostics[0].operation, 'upload');
      assert.equal(diagnostics[0].progressing, scenario === 'progressing-unknown');
      assert.equal(diagnostics[0].bytes_moved, 1024 * 1024 + 1);
    } else assert(duration >= 120_000);
    const stages = {first_records: firstRecords};
    const sample = {stages, diagnostics, revision:'fixture'};
    if (scenario !== 'completed') sample.error = {stage:'upload', code:outcome};
    else stages.upload = duration;
    const payload = result('fixture.' + scenario, [sample], new Date().toISOString(), true);
    assert.deepEqual(timingSample(payload).diagnostics, payload.diagnostics ?? null);
    console.log(JSON.stringify(payload));
    await page.close();
  }));
} finally { await browser.close(); }
