/* client/src/utils/sessionOwner.js (v5.338.0): a tab must not go on showing one person
   while the browser is signed in as another. Runs the real file. */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = f => fs.readFileSync(path.join(__dirname, '../../../client/src', f), 'utf8');
const box = {};
vm.runInNewContext(`${read('utils/sessionOwner.js').replace(/^export\s+/gm, '')}\nObject.assign(this, { sessionOwnerAction, storedUserId });`, box);
const act = box.sessionOwnerAction;

test('the same person everywhere: nothing happens', () => {
  expect(act('su', 'su', 'su')).toBe('ok');
  expect(act('su', 'su')).toBe('ok');
  expect(act('su', 'su', undefined)).toBe('ok');   // an older server does not say who
});

test('someone else signed in from another tab: this tab takes over that sign-in', () => {
  expect(act('su', 'teacher')).toBe('reload');
  expect(act('su', 'teacher', 'teacher')).toBe('reload');
});

test('the server sees someone the browser has no record of: sign in again', () => {
  expect(act('su', 'su', 'teacher')).toBe('signin');
  expect(act('su', null, 'teacher')).toBe('signin');
});

test('a tab nobody is signed in to is left alone; a damaged record is no record', () => {
  expect(act(null, 'su', 'su')).toBe('ok');
  expect(box.storedUserId('{"user":{"id":"su"}}')).toBe('su');
  for (const bad of [null, '', '{', 'null', '{}']) expect(box.storedUserId(bad)).toBeNull();
});

test('every Log out button ends the sign-in on the server', () => {
  for (const f of ['components/layout/TopBar.jsx', 'components/layout/Sidebar.jsx']) expect([f, /await authApi\.logout\(\)/.test(read(f))]).toEqual([f, true]);
});
