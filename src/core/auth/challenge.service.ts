import { Inject, Injectable, Optional, UnauthorizedException } from "@nestjs/common";
import { randomBytes } from "crypto";
import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type Redis from "ioredis";
import { PasskeyCredentialRepository } from "./passkey-credential.repository";

interface Challenge {
  id: string;
  message: string;
  createdAt: number;
  expiresAt: number;
  address: string;
}

export type WebAuthnChallengeType = "registration" | "authentication";

interface WebAuthnChallengeRecord {
  challenge: string;
  userId?: string;
  type: WebAuthnChallengeType;
  createdAt: number;
  expiresAt: number;
}

export type WebAuthnTransport =
  | "ble"
  | "cable"
  | "hybrid"
  | "internal"
  | "nfc"
  | "smart-card"
  | "usb";

export interface StoredPasskeyCredential {
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: WebAuthnTransport[];
  createdAt: number;
  lastUsedAt?: number;
}

@Injectable()
export class ChallengeService {
  private challenges = new Map<string, Challenge>();
  private readonly webAuthnChallenges = new Map<string, WebAuthnChallengeRecord>();
  private readonly challengeExpiration = 5 * 60 * 1000; // 5 minutes
  private readonly webAuthnChallengeExpiration = 5 * 60 * 1000;
  private readonly challengeKeyPrefix = "trellis:auth:challenge:";
  private readonly webAuthnChallengeKeyPrefix = "trellis:auth:webauthn-challenge:";

  constructor(
    @Optional()
    @Inject(PasskeyCredentialRepository)
    private readonly passkeyRepository?: PasskeyCredentialRepository,
    @Optional()
    @Inject("REDIS_CLIENT")
    private readonly redis?: Redis,
  ) {}

  private get useRedis(): boolean {
    return !!this.redis && process.env.NODE_ENV !== "test";
  }

  private challengeKey(challengeId: string): string {
    return `${this.challengeKeyPrefix}${challengeId}`;
  }

  private webAuthnChallengeKey(challenge: string): string {
    return `${this.webAuthnChallengeKeyPrefix}${challenge}`;
  }

  private async setWithTtl(key: string, value: string, ttlMs: number): Promise<void> {
    if (!this.redis) {
      return;
    }
    const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
    await this.redis.set(key, value, "EX", ttlSeconds, "NX");
  }

  private async getFromRedis<T>(key: string): Promise<T | null> {
    if (!this.redis) {
      return null;
    }
    const raw = await this.redis.get(key);
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  private async consumeFromRedis<T>(key: string): Promise<T | null> {
    if (!this.redis) {
      return null;
    }
    const raw = await this.redis.getdel(key);
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async issueChallengeForAddress(address: string): Promise<string> {
    const challengeId = randomBytes(32).toString("hex");
    const now = Date.now();
    const message = `Sign this message to authenticate: ${challengeId}`;

    const challenge: Challenge = {
      id: challengeId,
      message,
      createdAt: now,
      expiresAt: now + this.challengeExpiration,
      address: address.toLowerCase(),
    };

    if (this.useRedis) {
      await this.setWithTtl(
        this.challengeKey(challengeId),
        JSON.stringify(challenge),
        this.challengeExpiration,
      );
    } else {
      this.challenges.set(challengeId, challenge);
    }
    return message;
  }

  async getChallenge(challengeId: string): Promise<Challenge | null> {
    let challenge: Challenge | null = null;

    if (this.useRedis) {
      challenge = await this.getFromRedis<Challenge>(this.challengeKey(challengeId));
    } else {
      challenge = this.challenges.get(challengeId) ?? null;
    }

    if (!challenge) {
      return null;
    }

    if (Date.now() > challenge.expiresAt) {
      if (!this.useRedis) {
        this.challenges.delete(challengeId);
      }
      return null;
    }

    return challenge;
  }

  async consumeChallenge(challengeId: string): Promise<Challenge | null> {
    let challenge: Challenge | null = null;

    if (this.useRedis) {
      challenge = await this.consumeFromRedis<Challenge>(this.challengeKey(challengeId));
    } else {
      challenge = this.challenges.get(challengeId) ?? null;
      if (challenge) {
        this.challenges.delete(challengeId);
      }
    }

    if (!challenge) {
      return null;
    }

    if (Date.now() > challenge.expiresAt) {
      return null;
    }

    return challenge;
  }

  extractChallengeId(message: string): string | null {
    const match = message.match(/Sign this message to authenticate: (.+)$/);
    return match ? match[1] : null;
  }

  async generateWebAuthnChallenge(
    userId?: string,
    type: WebAuthnChallengeType = "authentication",
  ): Promise<string> {
    const challenge = randomBytes(32).toString("base64url");
    const now = Date.now();
    const record: WebAuthnChallengeRecord = {
      challenge,
      userId,
      type,
      createdAt: now,
      expiresAt: now + this.webAuthnChallengeExpiration,
    };

    if (this.useRedis) {
      await this.setWithTtl(
        this.webAuthnChallengeKey(challenge),
        JSON.stringify(record),
        this.webAuthnChallengeExpiration,
      );
    } else {
      this.webAuthnChallenges.set(challenge, record);
    }
    return challenge;
  }

  async getWebAuthnChallenge(challenge: string): Promise<WebAuthnChallengeRecord | null> {
    let record: WebAuthnChallengeRecord | null = null;

    if (this.useRedis) {
      record = await this.getFromRedis<WebAuthnChallengeRecord>(
        this.webAuthnChallengeKey(challenge),
      );
    } else {
      record = this.webAuthnChallenges.get(challenge) ?? null;
    }

    if (!record) {
      return null;
    }

    if (Date.now() > record.expiresAt) {
      if (!this.useRedis) {
        this.webAuthnChallenges.delete(challenge);
      }
      return null;
    }

    return record;
  }

  async consumeWebAuthnChallenge(
    challenge: string,
  ): Promise<WebAuthnChallengeRecord | null> {
    let record: WebAuthnChallengeRecord | null = null;

    if (this.useRedis) {
      record = await this.consumeFromRedis<WebAuthnChallengeRecord>(
        this.webAuthnChallengeKey(challenge),
      );
    } else {
      record = this.webAuthnChallenges.get(challenge) ?? null;
      if (record) {
        this.webAuthnChallenges.delete(challenge);
      }
    }

    if (!record) {
      return null;
    }

    if (Date.now() > record.expiresAt) {
      return null;
    }

    return record;
  }

  generatePasskeyRegistrationChallenge(userId: string): Promise<string> {
    return this.generateWebAuthnChallenge(userId, "registration");
  }

  generatePasskeyAuthenticationChallenge(userId: string): Promise<string> {
    return this.generateWebAuthnChallenge(userId, "authentication");
  }

  async storePasskeyCredential(
    userId: string,
    credential: Omit<StoredPasskeyCredential, "createdAt" | "lastUsedAt">,
  ): Promise<StoredPasskeyCredential> {
    const storedCredential: StoredPasskeyCredential = {
      ...credential,
      createdAt: Date.now(),
    };

    if (this.passkeyRepository) {
      await this.passkeyRepository.upsert({
        userId,
        credentialId: storedCredential.credentialId,
        publicKey: storedCredential.publicKey,
        counter: storedCredential.counter,
        transports: storedCredential.transports,
        createdAt: storedCredential.createdAt,
      });
    }

    return storedCredential;
  }

  async getStoredPasskeys(userId: string): Promise<StoredPasskeyCredential[]> {
    if (!this.passkeyRepository) {
      return [];
    }
    const records = await this.passkeyRepository.findByUserId(userId);
    return records.map((record) => ({
      credentialId: record.credentialId,
      publicKey: record.publicKey,
      counter: record.counter,
      transports: record.transports as WebAuthnTransport[],
      createdAt: record.createdAt.getTime(),
      lastUsedAt: record.lastUsedAt ? record.lastUsedAt.getTime() : undefined,
    }));
  }

  async verifyWebAuthnRegistration(
    userId: string,
    registrationResponse: any,
    expectedChallenge: string,
    rpID: string,
    expectedOrigin?: string,
  ): Promise<boolean> {
    const challenge = await this.consumeWebAuthnChallenge(expectedChallenge);
    if (!challenge) {
      throw new UnauthorizedException("Invalid or expired WebAuthn challenge");
    }

    if (challenge.userId && challenge.userId !== userId) {
      throw new UnauthorizedException("WebAuthn challenge mismatch for user");
    }

    const verification = await verifyRegistrationResponse({
      response: registrationResponse,
      expectedChallenge,
      expectedOrigin: expectedOrigin ?? "https://example.com",
      expectedRPID: rpID,
      requireUserVerification: false,
    });

    if (!verification.verified || !verification.registrationInfo) {
      throw new UnauthorizedException("Invalid WebAuthn registration response");
    }

    const credential = verification.registrationInfo.credential;
    const credentialId = this.resolveCredentialId(credential.id);
    const publicKey = Buffer.from(credential.publicKey).toString("base64url");

    await this.storePasskeyCredential(userId, {
      credentialId,
      publicKey,
      counter: Number(credential.counter ?? 0),
      transports: credential.transports ?? [],
    });

    return true;
  }

  async verifyWebAuthnAuthentication(
    userId: string,
    assertionResponse: any,
    expectedChallenge: string,
    rpID: string,
    expectedOrigin?: string,
  ): Promise<boolean> {
    const challenge = await this.consumeWebAuthnChallenge(expectedChallenge);
    if (!challenge) {
      throw new UnauthorizedException("Invalid or expired WebAuthn challenge");
    }

    if (challenge.userId && challenge.userId !== userId) {
      throw new UnauthorizedException("WebAuthn challenge mismatch for user");
    }

    const storedPasskeys = await this.getStoredPasskeys(userId);
    const credentialId = this.resolveCredentialId(
      assertionResponse?.id ?? assertionResponse?.rawId,
    );
    const passkey = storedPasskeys.find(
      (entry) =>
        entry.credentialId === credentialId ||
        this.resolveCredentialId(entry.credentialId) === credentialId,
    );

    if (!passkey) {
      throw new UnauthorizedException("Passkey not registered for this user");
    }

    const verification = await verifyAuthenticationResponse({
      response: assertionResponse,
      expectedChallenge,
      expectedOrigin: expectedOrigin ?? "https://example.com",
      expectedRPID: rpID,
      requireUserVerification: false,
      credential: {
        id: passkey.credentialId,
        publicKey: Buffer.from(passkey.publicKey, "base64url"),
        counter: passkey.counter,
        transports: passkey.transports,
      },
    });

    if (!verification.verified) {
      throw new UnauthorizedException("Invalid WebAuthn assertion signature");
    }

    const nextCounter = Number(verification.authenticationInfo.newCounter ?? passkey.counter);
    if (nextCounter <= passkey.counter) {
      throw new UnauthorizedException("Invalid or replayed WebAuthn assertion");
    }

    if (this.passkeyRepository) {
      await this.passkeyRepository.updateCounterAndLastUsed(
        passkey.credentialId,
        nextCounter,
        new Date(),
      );
    }

    return true;
  }

  verifyPasskeyRegistration(
    userId: string,
    registrationResponse: any,
    expectedChallenge: string,
    rpID: string,
    expectedOrigin?: string,
  ): Promise<boolean> {
    return this.verifyWebAuthnRegistration(
      userId,
      registrationResponse,
      expectedChallenge,
      rpID,
      expectedOrigin,
    );
  }

  verifyPasskeyAuthentication(
    userId: string,
    assertionResponse: any,
    expectedChallenge: string,
    rpID: string,
    expectedOrigin?: string,
  ): Promise<boolean> {
    return this.verifyWebAuthnAuthentication(
      userId,
      assertionResponse,
      expectedChallenge,
      rpID,
      expectedOrigin,
    );
  }

  private toBase64UrlString(value: string | Uint8Array | Buffer): string {
    if (typeof value === "string") {
      return value;
    }

    return Buffer.from(value).toString("base64url");
  }

  private resolveCredentialId(value: string | Uint8Array | Buffer | undefined): string {
    if (!value) {
      return "";
    }

    if (typeof value === "string") {
      return value;
    }

    return Buffer.from(value).toString("base64url");
  }
}
