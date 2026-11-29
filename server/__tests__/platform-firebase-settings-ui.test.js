const fs = require('fs');
const path = require('path');

const platformHtml = fs.readFileSync(path.resolve(__dirname, '../../platform.html'), 'utf8');
const opsConsole = fs.readFileSync(
  path.resolve(__dirname, '../../client/src/pages/ops/PlatformConsole.jsx'),
  'utf8',
);

function section(start, end) {
  const from = platformHtml.indexOf(start);
  const to = platformHtml.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Missing section: ${start}`);
  return platformHtml.slice(from, to);
}

describe('Platform Settings Firebase credential editor', () => {
  test('renders the encrypted key editor inside Branding & Settings', () => {
    const branding = section('async function renderBranding()', 'function _renderFirebaseState');
    expect(branding).toContain('id="ps-firebase-json"');
    expect(branding).toContain('id="ps-firebase-status"');
    expect(branding).toContain('saveFirebaseCredentials()');
    expect(branding).toContain('encrypted before storage in MongoDB');
  });

  test('saves through Platform Settings and clears the pasted secret', () => {
    const save = section('async function saveFirebaseCredentials()', 'async function clearFirebaseCredentials()');
    expect(save).toContain("api('PUT', '/settings', { firebaseServiceAccountJson: json })");
    expect(save).toContain("jsonEl.value = ''");
  });

  test('requires confirmation before clearing the stored key', () => {
    const clear = section('async function clearFirebaseCredentials()', 'async function saveBranding()');
    expect(clear).toContain('window.confirm');
    expect(clear).toContain("firebaseServiceAccountJson: ''");
  });

  test('does not leave the editor misplaced on the separate ops screen', () => {
    expect(opsConsole).not.toContain('PlatformFirebaseSettings');
  });
});
