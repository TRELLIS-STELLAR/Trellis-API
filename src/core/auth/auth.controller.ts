import {
  Body,
  Controller,
  Post,
  Get,
  Delete,
  UseGuards,
  Request,
  Param,
  Query,
  UnauthorizedException,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiBearerAuth,
  ApiProperty,
} from "@nestjs/swagger";
import { ChallengeService } from "./challenge.service";
import { WalletAuthService } from "./wallet-auth.service";
import { EmailLinkingService } from "./email-linking.service";
import { RecoveryService } from "./recovery.service";
import { SessionRecoveryService } from "./session-recovery.service";
import { DelegationService, DelegationPermission } from "./delegation.service";
import { JwtAuthGuard } from "./jwt.guard";
import { EnhancedAuthService } from "./enhanced-auth.service";
import { TokenBlacklistService } from "./token-blacklist.service";
import { RegisterDto, LoginDto, TwoFactorVerifyDto } from "./dto/auth.dto";
import { LinkEmailDto } from "./dto/link-email.dto";
import { VerifyEmailDto } from "./dto/verify-email.dto";
import { RequestRecoveryDto } from "./dto/request-recovery.dto";
import { LinkWalletDto } from "./dto/link-wallet.dto";
import { UnlinkWalletDto } from "./dto/unlink-wallet.dto";
import { RecoverWalletDto } from "./dto/recover-wallet.dto";
import { AuthenticatedHttpRequest } from "./strategies/interfaces/auth-strategy.interface";
import {
  RateLimit,
  SensitiveRateLimit,
} from "src/common/decorators/rate-limit.decorator";
import {
  Roles,
  Role,
  normalizeRole,
  getRolePermissions,
} from "src/common/decorators/roles.decorator";
import { evaluateUiPolicies } from "src/common/guard/rbac-ui-policy";
import { RolesGuard } from "src/common/guard/roles.guard";
import { Public } from "src/common/decorators/public.decorator";
import { AdminTwoFactorGuard } from "./guards/admin-two-factor.guard";
import { Telemetry } from "src/observability/telemetry.decorator";

export class RequestChallengeDto {
  @ApiProperty({
    description: "Ethereum wallet address",
    example: "0x1234567890abcdef1234567890abcdef1234567890",
    pattern: "^0x[a-fA-F0-9]{40}$",
  })
  address: string;
}

export class VerifySignatureDto {
  @ApiProperty({
    description: "Challenge message to sign",
    example:
      "Sign this message to authenticate with Trellis at 2024-02-25T05:30:00.000Z",
  })
  message: string;

  @ApiProperty({
    description: "ECDSA signature of the challenge message",
    example:
      "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  })
  signature: string;
}

// Auth endpoints are high-value targets — enforce strict per-user/IP limit: 5 req/min
@SensitiveRateLimit("auth")
@ApiTags("Authentication")
@Controller("auth")
export class AuthController {
  constructor(
    private readonly enhancedAuthService: EnhancedAuthService,
    private readonly tokenBlacklistService: TokenBlacklistService,
    private readonly challengeService: ChallengeService,
    private readonly walletAuthService: WalletAuthService,
    private readonly emailLinkingService: EmailLinkingService,
    private readonly recoveryService: RecoveryService,
    private readonly sessionRecoveryService: SessionRecoveryService,
    private readonly delegationService: DelegationService,
  ) {}

  private requireUserId(req: AuthenticatedHttpRequest): string {
    const userId = req.user?.sub || req.user?.id;
    if (!userId) {
      throw new UnauthorizedException("Authenticated user ID is required");
    }
    return userId;
  }

  private requireWalletAddress(req: AuthenticatedHttpRequest): string {
    const walletAddress = req.user?.address;
    if (!walletAddress) {
      throw new UnauthorizedException(
        "Authenticated wallet address is required",
      );
    }
    return walletAddress;
  }

  @Post("challenge")
  @ApiOperation({
    summary: "Request Authentication Challenge",
    description:
      "Request a challenge message to sign for wallet authentication",
    operationId: "requestChallenge",
  })
  @ApiBody({ type: RequestChallengeDto })
  @ApiResponse({
    status: 200,
    description: "Challenge issued successfully",
    schema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          example:
            "Sign this message to authenticate with Trellis at 2024-02-25T05:30:00.000Z",
        },
        address: {
          type: "string",
          example: "0x1234567890abcdef1234567890abcdef1234567890",
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: "Invalid wallet address format",
  })
  @ApiResponse({
    status: 429,
    description: "Too many requests",
  })
  requestChallenge(@Body() dto: RequestChallengeDto) {
    const message = this.challengeService.issueChallengeForAddress(dto.address);
    return {
      message,
      address: dto.address,
    };
  }

  // Wallet Authentication Endpoints

  @Post("verify")
  @Telemetry({
    operation: "wallet.authenticate",
    funnel: "auth_onboarding",
    step: "wallet_verify",
    actorType: "user",
  })
  @ApiOperation({
    summary: "Verify wallet signature",
    description:
      "Verify a signed challenge. If the account has 2FA enabled, returns " +
      "{ requiresTwoFactor: true, userId } instead of a token; complete login " +
      "via POST /auth/verify-2fa.",
  })
  async verifySignature(@Body() dto: VerifySignatureDto) {
    const result = (await this.walletAuthService.verifySignatureAndIssueToken(
      dto.message,
      dto.signature,
    )) as {
      token?: string;
      address: string;
      requiresTwoFactor?: boolean;
      userId?: string;
    };

    if (result.requiresTwoFactor) {
      return {
        requiresTwoFactor: true,
        userId: result.userId,
        address: result.address,
      };
    }

    return {
      token: result.token,
      address: result.address,
    };
  }

  @Post("verify-2fa")
  @ApiOperation({
    summary: "Complete wallet login with 2FA",
    description:
      "Verify the TOTP or backup code for a 2FA-enabled wallet account and " +
      "issue the authenticated wallet token.",
  })
  @ApiResponse({ status: 201, description: "2FA verified, token issued" })
  @ApiResponse({ status: 401, description: "Invalid code or account locked" })
  async verifyWalletTwoFactor(
    @Body() dto: { userId: string } & TwoFactorVerifyDto,
  ) {
    return this.walletAuthService.verifyWalletTwoFactorAndIssueToken(
      dto.userId,
      { code: dto.code, backupCode: dto.backupCode },
    );
  }

  // Email Linking Endpoints

  @UseGuards(JwtAuthGuard)
  @Post("link-email")
  async linkEmail(
    @Request() req: AuthenticatedHttpRequest,
    @Body() dto: LinkEmailDto,
  ) {
    const walletAddress = this.requireWalletAddress(req);
    return this.emailLinkingService.initiateEmailLinking(
      walletAddress,
      dto.email,
    );
  }

  @Post("verify-email")
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.emailLinkingService.verifyEmailAndLink(dto.token);
  }

  @UseGuards(JwtAuthGuard)
  @Get("account-info")
  async getAccountInfo(@Request() req: AuthenticatedHttpRequest) {
    const walletAddress = this.requireWalletAddress(req);
    return this.emailLinkingService.getAccountInfo(walletAddress);
  }

  @UseGuards(JwtAuthGuard)
  @Delete("unlink-email")
  async unlinkEmail(@Request() req: AuthenticatedHttpRequest) {
    const walletAddress = this.requireWalletAddress(req);
    return this.emailLinkingService.unlinkEmail(walletAddress);
  }

  // Recovery Endpoints

  @Post("recovery/request")
  async requestRecovery(@Body() dto: RequestRecoveryDto) {
    return this.recoveryService.requestRecovery(dto.email);
  }

  @Post("recovery/verify")
  async verifyRecovery(@Body() dto: RequestRecoveryDto) {
    return this.recoveryService.verifyRecoveryAndGetChallenge(dto.email);
  }

  // Wallet Management Endpoints

  @RateLimit({ level: "auth", limit: 5, windowMs: 60000 })
  @UseGuards(JwtAuthGuard)
  @Post("link-wallet")
  async linkWallet(
    @Request() req: AuthenticatedHttpRequest,
    @Body() dto: LinkWalletDto,
  ) {
    const userId = this.requireUserId(req);
    return this.walletAuthService.linkWallet(
      userId,
      dto.walletAddress,
      dto.message,
      dto.signature,
      dto.walletName,
      dto.permissions,
      { ip: req.ip, userAgent: req.headers?.["user-agent"] },
    );
  }

  @RateLimit({ level: "auth", limit: 5, windowMs: 60000 })
  @UseGuards(JwtAuthGuard)
  @Post("unlink-wallet")
  async unlinkWallet(
    @Request() req: AuthenticatedHttpRequest,
    @Body() dto: UnlinkWalletDto,
  ) {
    const userId = this.requireUserId(req);
    return this.walletAuthService.unlinkWallet(userId, dto.walletId);
  }

  @UseGuards(JwtAuthGuard)
  @Get("wallets")
  async getUserWallets(@Request() req: AuthenticatedHttpRequest) {
    const userId = this.requireUserId(req);
    return this.walletAuthService.getUserWallets(userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get("wallets/:walletId")
  async getWallet(
    @Param("walletId") walletId: string,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.walletAuthService.getWallet(walletId, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post("wallets/:walletId/set-primary")
  async setPrimaryWallet(
    @Param("walletId") walletId: string,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.walletAuthService.setPrimaryWallet(walletId, userId);
  }

  @RateLimit({ level: "auth", limit: 3, windowMs: 60000 })
  @Post("recover-wallet")
  async recoverWallet(@Body() dto: RecoverWalletDto) {
    return this.walletAuthService.recoverWallet(dto.email, dto.recoveryToken);
  }

  // Advanced Session Recovery Endpoints

  @RateLimit({ level: "auth", limit: 3, windowMs: 60000 })
  @Post("recovery/backup-code/initiate")
  async initiateBackupCodeRecovery(
    @Body() dto: { walletAddress: string; backupCode: string },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    return this.sessionRecoveryService.initiateBackupCodeRecovery(
      dto.walletAddress,
      dto.backupCode,
      { ip: req.ip, userAgent: req.headers?.["user-agent"] },
    );
  }

  @RateLimit({ level: "auth", limit: 3, windowMs: 60000 })
  @Post("recovery/email/initiate")
  async initiateEmailRecovery(
    @Body() dto: { email: string },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    return this.sessionRecoveryService.initiateEmailRecovery(dto.email, {
      ip: req.ip,
      userAgent: req.headers?.["user-agent"],
    });
  }

  @RateLimit({ level: "auth", limit: 5, windowMs: 60000 })
  @Post("recovery/email/verify")
  async verifyEmailRecoveryCode(
    @Body() dto: { sessionId: string; code: string },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    return this.sessionRecoveryService.verifyEmailRecoveryCode(
      dto.sessionId,
      dto.code,
      { ip: req.ip, userAgent: req.headers?.["user-agent"] },
    );
  }

  @Post("recovery/complete")
  async completeRecovery(
    @Body() dto: { sessionId: string; message: string; signature: string },
  ) {
    return this.sessionRecoveryService.completeRecovery(
      dto.sessionId,
      dto.message,
      dto.signature,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get("recovery/status/:walletId")
  async getRecoveryStatus(
    @Param("walletId") walletId: string,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.sessionRecoveryService.getRecoveryStatus(walletId, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post("recovery/backup-code/generate")
  async generateBackupCodes(
    @Body() dto: { walletId: string },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.sessionRecoveryService.generateBackupCodes(
      dto.walletId,
      userId,
    );
  }

  // Delegation Endpoints

  @UseGuards(JwtAuthGuard)
  @RateLimit({ level: "auth", limit: 5, windowMs: 60000 })
  @Post("delegation/request")
  async requestDelegation(
    @Body()
    dto: {
      delegatorWalletId: string;
      delegateAddress: string;
      permissions: DelegationPermission[];
      expiresAt: string;
    },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.delegationService.requestDelegation(
      userId,
      {
        delegatorWalletId: dto.delegatorWalletId,
        delegateAddress: dto.delegateAddress,
        permissions: dto.permissions,
        expiresAt: new Date(dto.expiresAt),
      },
      { ip: req.ip, userAgent: req.headers?.["user-agent"] },
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post("delegation/complete")
  async completeDelegation(
    @Body() dto: { delegateWalletId: string; signature: string },
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.delegationService.completeDelegation(
      userId,
      dto.delegateWalletId,
      dto.signature,
      { ip: req.ip, userAgent: req.headers?.["user-agent"] },
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post("delegation/:delegationId/revoke")
  async revokeDelegation(
    @Param("delegationId") delegationId: string,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.delegationService.revokeDelegation(userId, delegationId, {
      ip: req.ip,
      userAgent: req.headers?.["user-agent"],
    });
  }

  @UseGuards(JwtAuthGuard)
  @Get("delegations")
  async getUserDelegations(@Request() req: AuthenticatedHttpRequest) {
    const userId = this.requireUserId(req);
    return this.delegationService.getUserDelegations(userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get("delegations/wallet/:walletId")
  async getWalletDelegations(
    @Param("walletId") walletId: string,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    const userId = this.requireUserId(req);
    return this.delegationService.getWalletDelegations(walletId, userId);
  }

  // Admin Endpoints (RBAC protected + mandatory 2FA for admins)

  @Roles(Role.ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard, AdminTwoFactorGuard)
  @ApiBearerAuth()
  @Get("admin/users")
  async listUsers() {
    // Example admin-only endpoint
    return { message: "Admin access granted. User listing would go here." };
  }

  @Roles(Role.ADMIN, Role.OPERATOR)
  @UseGuards(JwtAuthGuard, RolesGuard, AdminTwoFactorGuard)
  @ApiBearerAuth()
  @Get("admin/stats")
  async getStats() {
    // Example operator/admin endpoint
    return { message: "Stats access granted for admin/operator roles." };
  }

  // Traditional Auth Endpoints

  @Public()
  @Post("register")
  @ApiOperation({ summary: "Register with email and password" })
  async register(
    @Body() dto: RegisterDto,
    @Request() req: AuthenticatedHttpRequest,
  ) {
    return this.enhancedAuthService.register(
      dto,
      req.ip ?? "unknown",
      req.headers?.["user-agent"],
    );
  }

  @Post("login")
  @ApiOperation({ summary: "Login with email and password" })
  async login(@Body() dto: LoginDto, @Request() req: AuthenticatedHttpRequest) {
    return this.enhancedAuthService.login(
      dto,
      req.ip ?? "unknown",
      req.headers?.["user-agent"],
    );
  }

  @Post("logout")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Logout and invalidate current token" })
  async logout(@Request() req: AuthenticatedHttpRequest) {
    const jti = req.user?.jti;
    const exp = req.user?.exp;
    const userId = req.user?.sub;
    // Revoke access token jti if it exists
    if (jti && exp) {
      this.tokenBlacklistService.revoke(jti, exp * 1000); // exp is in seconds, convert to ms
    }
    // Revoke all refresh tokens for this user
    if (userId) {
      await this.enhancedAuthService.revokeAllRefreshTokens(userId);
      // Invalidate access tokens on other devices that this user still holds
      await this.tokenBlacklistService.revokeSubjectSessions(userId);
    }
    return { message: "Logged out successfully" };
  }

  @Get("status")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Check authentication status" })
  async getStatus(@Request() req: AuthenticatedHttpRequest) {
    const userId = req.user?.sub;
    const user = userId
      ? await this.enhancedAuthService.validateUser(userId)
      : null;
    if (!user) {
      return { isAuthenticated: false, user: null };
    }
    return {
      isAuthenticated: true,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        role: user.role,
        referralCode: user.referralCode,
      },
    };
  }

  @Get("me/capabilities")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get current user role capabilities and permissions",
    description:
      "Returns assigned role, granular permissions, and UI action enablement capabilities.",
  })
  async getCapabilities(@Request() req: AuthenticatedHttpRequest) {
    const rawRole = req.user?.role ?? (req.user?.roles?.[0] || Role.USER);
    const role = normalizeRole(rawRole);
    const permissions = getRolePermissions(role);
    const { capabilities, allowedActions } = evaluateUiPolicies(role);

    return {
      userId: req.user?.sub || req.user?.id,
      role,
      roles: [role],
      permissions,
      capabilities,
      allowedActions,
    };
  }

  @Get("permissions")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "List permissions granted to authenticated user" })
  async getPermissions(@Request() req: AuthenticatedHttpRequest) {
    const rawRole = req.user?.role ?? (req.user?.roles?.[0] || Role.USER);
    const role = normalizeRole(rawRole);
    return {
      role,
      permissions: getRolePermissions(role),
    };
  }
}
