import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

// The Touch ID public key is kept on disk so it survives restarts. It is sealed with a random key
// kept in the macOS Keychain, so a key file written by anything that can't read that Keychain item
// is detected and ignored. Nothing on disk is derived from the database password.

export interface StoredCredential {
  id: string; // base64url credential id
  publicKey: Uint8Array;
  counter: number;
  transports?: string[];
}

interface CredentialFile {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports?: string[];
  seal: string; // hex HMAC over id and public key
}

export type CredentialState =
  | { state: 'none' }
  | { state: 'tampered' }
  | { state: 'unavailable'; reason: string }
  | { state: 'valid'; credential: StoredCredential };

/** Where the sealing key comes from; tests use one kept in memory. */
export interface SealKeySource {
  key(): Promise<Buffer>;
}

const SERVICE = 'query-gate';
const ACCOUNT = 'credential-seal';
const ITEM_NOT_FOUND = 44;

/**
 * A random key in the login Keychain, in an item that trusts no application: every read asks
 * the person to allow it. "Always Allow" would let anything running as them read it silently.
 */
export class KeychainSealKey implements SealKeySource {
  async key(): Promise<Buffer> {
    const found = await security(['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
    if (found.code === 0) return Buffer.from(found.stdout.trim(), 'hex');
    if (found.code !== ITEM_NOT_FOUND) {
      throw new Error(
        `The Keychain refused the key (${found.stderr.trim() || `exit ${found.code}`}).`,
      );
    }
    const key = randomBytes(32);
    // Through `security -i` so the key never appears in a process listing; -T "" trusts no app.
    await securityInteractive(
      `add-generic-password -s ${SERVICE} -a ${ACCOUNT} -w ${key.toString('hex')} -T ""\n`,
    );
    return key;
  }
}

export class CredentialStore {
  constructor(private readonly path: string) {}

  load(sealKey: Buffer): CredentialState {
    const file = this.readFile();
    if (!file) return existsSync(this.path) ? { state: 'tampered' } : { state: 'none' };
    const expected = sealOf(sealKey, file.id, file.publicKey);
    const actual = Buffer.from(file.seal, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return { state: 'tampered' };
    return {
      state: 'valid',
      credential: {
        id: file.id,
        publicKey: new Uint8Array(Buffer.from(file.publicKey, 'base64url')),
        counter: file.counter,
        transports: file.transports,
      },
    };
  }

  save(cred: StoredCredential, sealKey: Buffer): void {
    const publicKey = Buffer.from(cred.publicKey).toString('base64url');
    this.write({
      id: cred.id,
      publicKey,
      counter: cred.counter,
      transports: cred.transports,
      seal: sealOf(sealKey, cred.id, publicKey).toString('hex'),
    });
  }

  /** The counter isn't sealed: it only detects cloned authenticators. */
  updateCounter(counter: number): void {
    const file = this.readFile();
    if (file) this.write({ ...file, counter });
  }

  private readFile(): CredentialFile | undefined {
    try {
      const f = JSON.parse(readFileSync(this.path, 'utf8')) as CredentialFile;
      return typeof f.id === 'string' &&
        typeof f.publicKey === 'string' &&
        typeof f.seal === 'string'
        ? f
        : undefined;
    } catch {
      return undefined;
    }
  }

  private write(f: CredentialFile): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function sealOf(key: Buffer, id: string, publicKey: string): Buffer {
  return createHmac('sha256', key).update(`${id}.${publicKey}`).digest();
}

function security(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile('security', args, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      resolve({ code: typeof err.code === 'number' ? err.code : -1, stdout, stderr });
    });
  });
}

function securityInteractive(commands: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    child.once('error', reject);
    child.once('exit', code =>
      code === 0 && !stderr.trim()
        ? resolve()
        : reject(
            new Error(`Couldn't store the key in the Keychain: ${stderr.trim() || `exit ${code}`}`),
          ),
    );
    child.stdin.end(commands);
  });
}
