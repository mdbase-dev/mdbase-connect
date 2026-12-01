// This function also runs inside the synthetic page. Keep it self-contained.
export function diagnostic(value) {
  const keys = ['operation', 'elapsed_ms', 'progressing', 'bytes_moved', 'app_version', 'sdk_version'];
  if (!value || typeof value !== 'object' || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) return null;
  const {operation, elapsed_ms, progressing, bytes_moved, app_version, sdk_version} = value;
  const version = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})(?:-(?:alpha|beta|rc)\.(?:0|[1-9][0-9]{0,5}))?$/;
  if (!['connect', 'read', 'write', 'receipt', 'upload', 'setup', 'consent', 'control'].includes(operation) ||
      !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 0 || elapsed_ms > 600_000 ||
      typeof progressing !== 'boolean' || !Number.isSafeInteger(bytes_moved) || bytes_moved < 0 || bytes_moved > 2 ** 40 ||
      typeof app_version !== 'string' || !version.test(app_version) ||
      typeof sdk_version !== 'string' || !version.test(sdk_version)) return null;
  return {operation, elapsed_ms, progressing, bytes_moved, app_version, sdk_version};
}

function observe(origin, project) {
  if (window !== window.top || location.origin !== origin) return;
  const items = [];
  const accept = entries => {
    for (const entry of entries) {
      if (entry.name !== 'mdbase:sdk:diagnostic:production') continue;
      const item = project(entry.detail);
      if (item) items.push(item);
      if (items.length === 32) { observer.disconnect(); break; }
    }
  };
  const observer = new PerformanceObserver(list => accept(list.getEntries()));
  observer.observe({type: 'mark'});
  Object.defineProperty(window, 'readSdkTimingDiagnostics', {value: () => {
    if (items.length < 32) accept(observer.takeRecords());
    return items.slice();
  }});
}

// Only runner-owned code and its fixed origin go into the browser.
export async function instrumentDiagnostics(page, origin, enabled) {
  if (enabled === true) await page.addInitScript({content:
    '(' + observe.toString() + ')(' + JSON.stringify(origin) + ',' + diagnostic.toString() + ')'});
}

// Validate again at the trusted process boundary, including the across-visit cap.
export function runDiagnostics(samples) {
  const items = [];
  for (const sample of samples) {
    if (!Array.isArray(sample.diagnostics)) continue;
    for (const value of sample.diagnostics.slice(0, 32)) {
      const item = diagnostic(value);
      if (item) items.push(item);
      if (items.length === 32) return items;
    }
  }
  return items;
}
