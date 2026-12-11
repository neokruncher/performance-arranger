import assert from 'node:assert/strict';
import test from 'node:test';
import { parseScreenLocked } from './process.mjs';

// Exact shape of `ioreg -n Root -d1 -a` on macOS 15/26 — the key is absent
// entirely while unlocked, and indented under Root while locked.
const LOCKED = `<dict>
\t\t\t<key>CGSSessionScreenIsLocked</key>
\t\t\t<true/>
\t\t\t<key>kCGSSessionOnConsoleKey</key>
\t\t\t<true/>
</dict>`;
const UNLOCKED = `<dict>
\t\t\t<key>kCGSSessionOnConsoleKey</key>
\t\t\t<true/>
</dict>`;

test('a locked login session is detected across ioreg whitespace', () => {
  assert.equal(parseScreenLocked(LOCKED), true);
  assert.equal(parseScreenLocked(LOCKED.replaceAll('\n\t\t\t', '')), true);
});

test('an unlocked session, an explicit false, and unreadable output are not locked', () => {
  assert.equal(parseScreenLocked(UNLOCKED), false);
  assert.equal(
    parseScreenLocked('<key>CGSSessionScreenIsLocked</key><false/>'),
    false,
  );
  assert.equal(parseScreenLocked(''), false);
  assert.equal(parseScreenLocked(undefined), false);
});
