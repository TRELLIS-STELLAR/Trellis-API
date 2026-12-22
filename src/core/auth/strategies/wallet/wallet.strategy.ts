import {
  Injectable,
  Logger,
  UnauthorizedException,
  BadRequestException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { verifyMessage } from "ethers";
import { Keypair } from "@stellar/stellar-sdk";
import {
  AuthStrategy,
  AuthResult,
  AuthPayload,
  WalletCredentials,
} from "../interfaces/auth-strategy.interface";
import { ChallengeService } from "src/core/auth/challenge.service";
import { User } from "src/core/user/entities/user.entity";
import { Wallet } from "src/core/auth/entities/wallet.entity";
import { resolveRateLimitTierFromRole } from "src/config/quota.config";

/**
 * Wallet-based authentication strategy
 * Uses Ethereum wallet signatures for authentication
 */
@Injectable()
export class WalletStrategy implements AuthStrategy {
  readonly name = "wallet";
  private readonly logger = new Logger(WalletStrategy.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly challengeService: ChallengeService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Wallet)
    private readonly walletRepository: Repository<Wallet>,
  ) {}

  /**
   * Check if wallet strategy is enabled
   */
  get isEnabled(): boolean {
    return this.configService.get<boolean>("AUTH_WALLET_ENABLED", true);
  }

  /**
   * Authenticate using wallet signature
   * @param credentials - Wallet credentials containing message and signature
   * @returns Authentication result with JWT token
   */
  async authenticate(credentials: unknown): Promise<AuthResult> {
    const { message, signature } = credentials as WalletCredentials;

    if (!message || !signature) {
      throw new BadRequestException("Message and signature are required");
    }

    // Extract challenge ID from message
    const challengeId = this.challengeService.extractChallengeId(message);
    if (!challengeId) {
      throw new UnauthorizedException("Invalid challenge message format");
    }

    // Peek at the challenge first so we only consume it after successful verification
    const challenge = this.challengeService.getChallenge
      ? this.challengeService.getChallenge(challengeId)
      : undefined;

    if (this.challengeService.getChallenge && !challenge) {
      throw new UnauthorizedException(
        "Challenge not found or expired. Please request a new challenge.",
      );
    }

    const challengeAddress = challenge?.address;
    const isStellar = this.isStellarAddress(challengeAddress);

    // Verify the signature
    let verifiedAddress: string;
    if (isStellar) {
      verifiedAddress = this.verifyStellarSignature(
        challengeAddress as string,
        message,
        signature,
      );
    } else {
      try {
        verifiedAddress = verifyMessage(message, signature);
      } catch (error) {
        throw new UnauthorizedException("Invalid signature");
      }

      if (
        challengeAddress &&
        verifiedAddress.toLowerCase() !== challengeAddress.toLowerCase()
      ) {
        throw new UnauthorizedException(
          "Signature does not match challenge address",
        );
      }
    }

    // Consume the challenge now that the signature is verified
    const consumed = this.challengeService.consumeChallenge(challengeId);
    if (!consumed) {
      throw new UnauthorizedException(
        "Challenge not found or expired. Please request a new challenge.",
      );
    }

    const normalizedAddress = this.normalizeAddress(verifiedAddress);

    // Fetch wallet to get associated user and email if linked
    const wallet = await this.walletRepository.findOne({
      where: { address: normalizedAddress },
      relations: ["user"],
    });
    const user = wallet?.user;

    // Issue JWT token with email and role if available
    const payload: AuthPayload = {
      address: normalizedAddress,
      email: user?.emailVerified ? (user.email ?? undefined) : undefined,
      role: user?.role || "user",
      tier: resolveRateLimitTierFromRole(user?.role),
      iat: Math.floor(Date.now() / 1000),
      type: "wallet",
    };

    const token = this.jwtService.sign({ sub: user?.id, ...payload });

    this.logger.log(`Wallet authenticated: ${normalizedAddress}`);

    return {
      token,
      user: {
        address: normalizedAddress,
        email: user?.emailVerified ? (user.email ?? undefined) : undefined,
        role: user?.role || "user",
        tier: resolveRateLimitTierFromRole(user?.role),
        type: "wallet",
      },
    };
  }

  /**
   * Determine whether an address is a Stellar (ed25519) public key
   */
  private isStellarAddress(address?: string): boolean {
    if (!address) {
      return false;
    }
    return /^G[A-Z2-7]{55}$/.test(address);
  }

  /**
   * Normalize an address for storage/lookup: EVM addresses are lower-cased,
   * Stellar addresses are kept as-is.
   */
  private normalizeAddress(address: string): string {
    return this.isStellarAddress(address) ? address : address.toLowerCase();
  }

  /**
   * Verify a Stellar ed25519 signature against the challenge address
   */
  private verifyStellarSignature(
    address: string,
    message: string,
    signature: string,
  ): string {
    let keypair: Keypair;
    try {
      keypair = Keypair.fromPublicKey(address);
    } catch (error) {
      throw new UnauthorizedException("Invalid Stellar address");
    }

    const signatureBuffer = this.decodeSignature(signature);
    if (!signatureBuffer) {
      throw new UnauthorizedException("Invalid signature");
    }

    let isValid = false;
    try {
      isValid = keypair.verify(Buffer.from(message, "utf8"), signatureBuffer);
    } catch (error) {
      throw new UnauthorizedException("Invalid signature");
    }

    if (!isValid) {
      throw new UnauthorizedException(
        "Signature does not match challenge address",
      );
    }

    return address;
  }

  /**
   * Decode a signature provided as base64 or hex
   */
  private decodeSignature(signature: string): Buffer | null {
    const trimmed = signature.trim();
    if (!trimmed) {
      return null;
    }

    // Hex-encoded signature
    if (/^(0x)?[0-9a-fA-F]+$/.test(trimmed) && trimmed.replace(/^0x/, "").length % 2 === 0) {
      const hex = trimmed.replace(/^0x/, "");
      const buffer = Buffer.from(hex, "hex");
      if (buffer.length > 0) {
        return buffer;
      }
    }

    // Base64-encoded signature
    try {
      const buffer = Buffer.from(trimmed, "base64");
      if (buffer.length > 0) {
        return buffer;
      }
    } catch (error) {
      return null;
    }

    return null;
  }

  /**
   * Validate a JWT token
   * @param token - The JWT token to validate
   * @returns The decoded payload or null if invalid
   */
  async validateToken(token: string): Promise<AuthPayload | null> {
    try {
      return this.jwtService.verify(token) as AuthPayload;
    } catch (error) {
      this.logger.warn("Token validation failed", error);
      return null;
    }
  }
}
