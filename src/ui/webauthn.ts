import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { StoredCredential } from './credential.js';

/** WebAuthn ceremonies, behind an interface so tests can stand in for the authenticator. */
export interface Verifier {
  registrationOptions(): Promise<{ options: unknown; challenge: string }>;
  verifyRegistration(response: unknown, challenge: string): Promise<StoredCredential | null>;
  authenticationOptions(
    credential: StoredCredential,
  ): Promise<{ options: unknown; challenge: string }>;
  verifyAuthentication(
    response: unknown,
    challenge: string,
    credential: StoredCredential,
  ): Promise<{ verified: boolean; newCounter: number }>;
}

/** Touch ID (a platform authenticator) with user verification required on every ceremony. */
export class WebAuthnVerifier implements Verifier {
  private readonly rpID = 'localhost';

  constructor(private readonly origin: string) {}

  async registrationOptions() {
    const options = await generateRegistrationOptions({
      rpName: 'query-gate',
      rpID: this.rpID,
      userName: 'query-gate',
      attestationType: 'none',
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'discouraged',
      },
    });
    return { options, challenge: options.challenge };
  }

  async verifyRegistration(response: unknown, challenge: string): Promise<StoredCredential | null> {
    const res = await verifyRegistrationResponse({
      response: response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      requireUserVerification: true,
    });
    // Touch ID only: a roaming or software authenticator isn't accepted.
    const attachment = (response as { authenticatorAttachment?: unknown }).authenticatorAttachment;
    if (!res.verified || attachment !== 'platform') return null;
    const c = res.registrationInfo.credential;
    return { id: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports };
  }

  async authenticationOptions(credential: StoredCredential) {
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: [{ id: credential.id, transports: credential.transports as never }],
      userVerification: 'required',
    });
    return { options, challenge: options.challenge };
  }

  async verifyAuthentication(response: unknown, challenge: string, credential: StoredCredential) {
    const res = await verifyAuthenticationResponse({
      response: response as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      credential: {
        id: credential.id,
        publicKey: credential.publicKey as never,
        counter: credential.counter,
      },
      requireUserVerification: true,
    });
    return { verified: res.verified, newCounter: res.authenticationInfo.newCounter };
  }
}
