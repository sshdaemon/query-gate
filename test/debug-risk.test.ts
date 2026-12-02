import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { launchRisk, nativeDebuggerRisk } from '../src/ui/debug-risk.js';

const DEBUGGABLE = '<dict><key>com.apple.security.get-task-allow</key><true/></dict>';

const answers = (devMode: string | null, entitlements: string | null) => (cmd: string) =>
  cmd === 'DevToolsSecurity' ? devMode : entitlements;

describe('nativeDebuggerRisk', () => {
  it('is fine with Developer Mode off', () => {
    assert.equal(
      nativeDebuggerRisk('node', answers('Developer mode is currently disabled.', DEBUGGABLE)),
      null,
    );
  });

  it('is fine when node cannot be debugged', () => {
    assert.equal(
      nativeDebuggerRisk('node', answers('Developer mode is currently enabled.', '<dict></dict>')),
      null,
    );
  });

  it('refuses with Developer Mode on and a debuggable node', () => {
    assert.match(
      String(
        nativeDebuggerRisk('node', answers('Developer mode is currently enabled.', DEBUGGABLE)),
      ),
      /Developer Mode is on/,
    );
  });

  it('refuses when neither can be checked', () => {
    assert.notEqual(nativeDebuggerRisk('node', answers(null, null)), null);
  });
});

describe('launchRisk', () => {
  const plain = ['--disable-sigusr1'];

  it('accepts the query-gate command, and the dev command without the tsx cache', () => {
    assert.equal(launchRisk(plain, {}), null);
    assert.equal(
      launchRisk(['--disable-sigusr1', '--import', 'tsx'], { TSX_DISABLE_CACHE: '1' }),
      null,
    );
  });

  it('refuses code loaded through the environment', () => {
    assert.match(
      String(launchRisk(plain, { NODE_OPTIONS: '--import=/tmp/x.mjs' })),
      /NODE_OPTIONS/,
    );
    assert.match(
      String(launchRisk(plain, { DYLD_INSERT_LIBRARIES: '/tmp/x.dylib' })),
      /DYLD_INSERT_LIBRARIES/,
    );
  });

  it('refuses other flags, a missing --disable-sigusr1, and tsx with its cache', () => {
    assert.match(
      String(launchRisk(['--disable-sigusr1', '--require', '/tmp/x.js'], {})),
      /other flags/,
    );
    assert.match(String(launchRisk([], {})), /--disable-sigusr1/);
    assert.match(
      String(launchRisk(['--disable-sigusr1', '--import', 'tsx'], {})),
      /TSX_DISABLE_CACHE/,
    );
  });
});
