#!/usr/bin/env node
import {readFile, writeFile, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {resolve, dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from '@playwright/test';
import {instrumentDiagnostics} from './diagnostics.mjs';
import {apps, sizes, result, median, measuredStages} from './results.mjs';

const configPath = resolve(process.argv[2] ?? '');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const collectOnly = process.argv[3] === '--collect-only';
const sdkDiagnostics = config.sdk_diagnostics === true;
const warmSamples = config.samples ?? 3;
if (!Number.isInteger(warmSamples) || warmSamples < 3 || warmSamples > 7) throw Error('invalid_sample_count');
// Cold record windows per size. Their sum over the apps, with the warm visits,
// must stay under the runner's 80-minute service cap (docs/app-timings-runner.md).
const coldWindowMs = {'100': 180000, '1k': 240000, '10k': 600000};
for (const size of sizes) if (!/^[0-9a-f-]{36}$/.test(config.collections[size])) throw Error('invalid_collection_config');
const portalState = JSON.parse(await readFile(config.portal_state, 'utf8'));
// Only the control-plane login is reused. Every cold app origin starts empty.
if (portalState.origins?.length || portalState.cookies.some(cookie => cookie.domain !== 'connect.mdbase.dev')) throw Error('invalid_portal_state');
const ingestToken = collectOnly ? null : (await readFile(config.token_file, 'utf8')).trim();
if (!collectOnly && (!ingestToken || /\s/.test(ingestToken))) throw Error('invalid_ingest_token');
const output = resolve(config.output);
await mkdir(dirname(output), {recursive: true, mode: 0o700});
const report = [];
const launchArgs = ['--enable-precise-memory-info'];
const browser = await chromium.launch({headless: true, args: launchArgs});
const failed = (stage, code, revision = 'unavailable', visited = true) => ({stages: {}, revision, visited, error: {stage, code}});

async function revision(page) {
  return page.evaluate(() => {
    const meta = document.querySelector('meta[name="mdbase-build"]')?.content;
    if (/^[a-f0-9]{12,40}$/.test(meta ?? '')) return meta;
    const entry = [...document.querySelectorAll('script[type="module"][src]')]
      .map(script => new URL(script.src).pathname).find(path => /\/assets\/index.*-[a-f0-9]{12}\.js$/.test(path));
    return entry?.match(/-([a-f0-9]{12})\.js$/)?.[1] ?? 'unavailable';
  });
}

async function instrument(page, selector) {
  await page.addInitScript(({selector}) => {
    const sample = {firstRecords: null, lcp: null, setupRequired: false};
    const visible = element => {
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && style.visibility === 'visible' && style.display !== 'none';
    };
    new PerformanceObserver(list => {
      const entries = list.getEntries(); sample.lcp = entries.at(-1).startTime;
    }).observe({type: 'largest-contentful-paint', buffered: true});
    let checking = false;
    const observer = new MutationObserver(() => {
      if (sample.firstRecords !== null || checking) return;
      checking = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        checking = false;
        sample.setupRequired = [...document.querySelectorAll('.mdbase-collections-gate[data-phase="needs_setup"]')].some(visible);
        if ([...document.querySelectorAll(selector)].some(visible)) {sample.firstRecords = performance.now(); observer.disconnect();}
      }));
    });
    observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});
    window.appTimings = sample;
  }, {selector});
}

async function visit(page, app, collection, cold, collectionName, timeout) {
  let build = 'unavailable', stage = 'navigation', error, approvalEpoch;
  try {
    await page.goto(`${apps[app].origin}/?collection=${encodeURIComponent(collection)}`, {waitUntil: 'domcontentloaded', timeout: 45000});
    build = await revision(page);
    stage = 'approval';
    if (cold) {
      // Automate consent with the saved portal login, then time cold records
      // from the approval response. App storage starts empty.
      const signIn = page.getByRole('button', {name: 'Sign in', exact: true});
      await signIn.waitFor({state: 'visible', timeout: 30000});
      const popupPromise = page.waitForEvent('popup');
      await signIn.click();
      const popup = await popupPromise;
      await popup.waitForLoadState('domcontentloaded');
      if (new URL(popup.url()).pathname === '/login') return failed('auth', 'auth_expired', build);
      await popup.getByRole('option', {name: collectionName, exact: true}).click({timeout: 30000});
      const [approved] = await Promise.all([
        popup.waitForResponse(response => response.request().method() === 'POST' && /^https:\/\/connect\.mdbase\.dev\/v1\/pairing-requests\/[^/]+\/approve$/.test(response.url()), {timeout: 30000}),
        popup.locator('.approval-actions button.is-primary').click({timeout: 30000}),
      ]);
      if (!approved.ok()) return failed(approved.status() === 401 ? 'auth' : 'approval', approved.status() === 401 ? 'auth_expired' : `http_${approved.status()}`, build);
      const timing = approved.request().timing();
      approvalEpoch = timing.startTime + timing.responseStart;
      await page.bringToFront();
    }
    stage = 'first_records';
    await page.waitForFunction(() => Number.isFinite(window.appTimings?.firstRecords) || window.appTimings?.setupRequired, null, {timeout});
    if (await page.evaluate(() => window.appTimings.setupRequired)) error = {stage: 'setup', code: 'setup_required'};
  } catch {
    // Never serialize browser exceptions: their messages contain URLs and IDs.
    error = {stage, code: page.isClosed() ? 'browser_closed' : 'timeout'};
  }
  try {
    const observation = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const marks = Object.fromEntries(['requested', 'approved', 'ready'].map(name => [name,
        performance.getEntriesByName(`mdbase:open:${name}`, 'mark')[0]?.startTime]));
      const query = performance.getEntriesByName('mdbase:query:first-result', 'mark').find(entry => entry.startTime >= marks.requested);
      const opening = performance.getEntriesByType('mark')
        .filter(entry => entry.name.startsWith('mdbase:open:stage:'))
        .map(entry => ({stage: entry.name.slice('mdbase:open:stage:'.length), at: entry.startTime}));
      return {
        firstRecords: window.appTimings.firstRecords, lcp: window.appTimings.lcp, timeOrigin: performance.timeOrigin, endedAt: performance.now(),
        ttfb: nav.responseStart - nav.requestStart,
        fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
        marks, firstQuery: query?.startTime, opening,
      };
    });
    const stages = measuredStages(observation, approvalEpoch);
    const session = await page.context().newCDPSession(page);
    await session.send('Performance.enable');
    const metrics = await session.send('Performance.getMetrics');
    await session.detach();
    const heap = metrics.metrics.find(metric => metric.name === 'JSHeapUsedSize')?.value;
    if (build === 'unavailable') error ??= {stage: 'revision', code: 'revision_missing'};
    if (stages.fcp === undefined || stages.lcp === undefined || !Number.isFinite(heap)) error ??= {stage: 'measurement', code: 'metrics_missing'};
    const diagnostics = sdkDiagnostics && new URL(page.url()).origin === apps[app].origin
      ? await page.evaluate(() => window.readSdkTimingDiagnostics?.()) : undefined;
    return {stages, revision: build, heap_bytes: heap, diagnostics, ...(error ? {error} : {})};
  } catch {
    return failed('measurement', 'browser_unavailable', build);
  }
}

async function cleanup(context, installationIds) {
  const overview = await context.request.get('https://connect.mdbase.dev/v1/me?native_storage=omit');
  if (!overview.ok()) throw Error('cleanup_unavailable');
  const body = await overview.json();
  const owned = [...new Set((body.installation_access ?? []).filter(row => installationIds.has(row.installation_id)).map(row => row.connector_id))];
  for (const id of owned) {
    const response = await context.request.delete(`https://connect.mdbase.dev/v1/account/installations/${encodeURIComponent(id)}`, {headers: {Origin: 'https://connect.mdbase.dev'}});
    if (!response.ok()) throw Error('cleanup_failed');
  }
  const check = await context.request.get('https://connect.mdbase.dev/v1/me?native_storage=omit');
  if (!check.ok() || (await check.json()).installation_access?.some(row => installationIds.has(row.installation_id))) throw Error('cleanup_failed');
}

try {
  const auth = await browser.newContext({storageState: portalState});
  const preflight = await auth.request.get('https://connect.mdbase.dev/v1/me?native_storage=omit');
  let authError = preflight.status() === 401 ? 'auth_expired' : preflight.ok() ? null : 'auth_unavailable';
  if (!authError) await auth.storageState({path: config.portal_state});
  if (!authError) {
    const pending = (await readFile(config.ledger_file, 'utf8').catch(error => {if (error.code === 'ENOENT') return ''; throw error;})).trim().split('\n').filter(Boolean);
    await cleanup(auth, new Set(pending));
    await writeFile(config.ledger_file, '', {mode: 0o600});
  }
  await auth.close();
  for (const app of Object.keys(apps)) for (const size of sizes) {
    const samples = {cold: [], warm: []};
    const checkedAt = {};
    if (authError) {
      samples.cold.push(failed('auth', authError, 'unavailable', false));
      for (let index = 0; index < warmSamples; index++) samples.warm.push(failed('auth', authError, 'unavailable', false));
      checkedAt.cold = checkedAt.warm = new Date().toISOString();
    } else {
      // A fresh on-disk profile per cell, as a person's own browser has. Ordinary
      // Playwright contexts are off-the-record: Chromium serves their app storage
      // (OPFS) from memory over IPC, about 1 ms per write against 0.02 ms on disk,
      // which made cold opens several times slower than people see (#1648).
      const profile = await mkdtemp(join(tmpdir(), 'app-timings-'));
      const context = await chromium.launchPersistentContext(profile, {headless: true, args: launchArgs, viewport: {width: 1440, height: 900}, locale: 'en-US'});
      await context.addCookies(portalState.cookies);
      const installationIds = new Set();
      context.on('request', request => {
        if (request.url() === 'https://connect.mdbase.dev/v1/pairing-requests' && request.method() === 'POST') {
          const id = request.postDataJSON()?.installation?.installation_id;
          if (id && !installationIds.has(id)) {
            installationIds.add(id);
            appendFileSync(config.ledger_file, id + '\n', {mode: 0o600});
          }
        }
      });
      try {
        const page = context.pages()[0] ?? await context.newPage();
        await instrumentDiagnostics(page, apps[app].origin, sdkDiagnostics);
        await instrument(page, apps[app].selector);
        const cold = await visit(page, app, config.collections[size], true, config.collection_names[size], coldWindowMs[size]);
        samples.cold.push(cold);
        checkedAt.cold = new Date().toISOString();
        if (cold.error?.stage === 'auth') authError = cold.error.code;
        // Warm visits use the fully opened cold context, never a partial cache.
        for (let index = 0; index < warmSamples; index++) {
          samples.warm.push(cold.error ? failed(authError ? 'auth' : 'first_records', authError ?? 'cold_incomplete', cold.revision, false)
            : await visit(page, app, config.collections[size], false, config.collection_names[size], 45000));
        }
        checkedAt.warm = new Date().toISOString();
      } finally {
        try {
          // Retain the journal if auth expired; authenticated recovery revokes it.
          if (!authError) {
            await cleanup(context, installationIds);
            await writeFile(config.ledger_file, '', {mode: 0o600});
          }
        } finally {await context.close(); await rm(profile, {recursive: true, force: true});}
      }
    }
    for (const mode of ['cold', 'warm']) {
      const timing = result(`${app}.${size}.${mode}`, samples[mode], checkedAt[mode], sdkDiagnostics);
      const heaps = samples[mode].map(sample => sample.heap_bytes).filter(Number.isFinite);
      report.push({timing, samples: samples[mode].filter(sample => sample.visited !== false).length, heap_bytes_median: heaps.length ? median(heaps) : null});
      await writeFile(output, JSON.stringify(report, null, 2) + '\n', {mode: 0o600});
      if (!collectOnly) {
        const response = await fetch('https://ops-ingest.mdbase.dev/v1/timings', {
          method: 'POST', headers: {Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json'}, body: JSON.stringify(timing), signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw Error(`ingest_http_${response.status}`);
      }
      console.log(JSON.stringify(timing));
    }
  }
} finally {await browser.close();}
