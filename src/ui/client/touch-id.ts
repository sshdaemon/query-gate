// Touch ID through WebAuthn, using the browser's own JSON helpers for the options and answers.
import { post } from './api.js';

type JsonCredentialApi = {
  parseCreationOptionsFromJSON(o: unknown): PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON(o: unknown): PublicKeyCredentialRequestOptions;
};

const api = (): JsonCredentialApi => {
  const pkc = window.PublicKeyCredential as unknown as Partial<JsonCredentialApi> | undefined;
  if (!pkc?.parseCreationOptionsFromJSON || !pkc.parseRequestOptionsFromJSON) {
    throw new Error('This browser has no WebAuthn JSON support. Use a current Chrome or Safari.');
  }
  return pkc as JsonCredentialApi;
};

const toJson = (cred: Credential | null): unknown => {
  if (!cred) throw new Error('Touch ID was cancelled.');
  return (cred as PublicKeyCredential).toJSON();
};

export async function registerTouchId(password: string): Promise<void> {
  const options = await post<unknown>('/api/webauthn/register-options', { password });
  const cred = await navigator.credentials.create({
    publicKey: api().parseCreationOptionsFromJSON(options),
  });
  await post('/api/webauthn/register', { response: toJson(cred) });
}

/** Approves the queries exactly as the page shows them; the server refuses if they changed. */
export async function approveBatch(
  batchId: number,
  shown: { id: number; hash: string }[],
): Promise<void> {
  const options = await post<unknown>(`/api/batches/${batchId}/approve-options`, { shown });
  const cred = await navigator.credentials.get({
    publicKey: api().parseRequestOptionsFromJSON(options),
  });
  await post(`/api/batches/${batchId}/approve`, { response: toJson(cred) });
}
