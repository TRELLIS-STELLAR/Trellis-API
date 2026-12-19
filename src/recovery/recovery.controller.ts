import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RecoveryService } from './recovery.service';
import { ListRecoveryEntriesDto, TransitionRecoveryStateDto } from './dto/recovery.dto';
import { OperationType } from '../common/contract/types/trellis-contract.types';

/**
 * Stable problem-details error codes for recovery endpoints (issue #619).
 * These codes are part of the public contract and must not change.
 */
export const RECOVERY_ERROR_CODES = {
  UNAUTHORIZED: 'RECOVERY_UNAUTHORIZED',
  FORBIDDEN: 'RECOVERY_FORBIDDEN',
  NOT_FOUND: 'RECOVERY_NOT_FOUND',
  ROLLBACK_VERIFICATION_FAILED: 'RECOVERY_ROLLBACK_VERIFICATION_FAILED',
  ROLLBACK_NOT_APPLICABLE: 'RECOVERY_ROLLBACK_NOT_APPLICABLE',
} as const;

export type RecoveryErrorCode =
  (typeof RECOVERY_ERROR_CODES)[keyof typeof RECOVERY_ERROR_CODES];

function problemDetails(
  status: number,
  code: RecoveryErrorCode,
  detail: string,
  instance?: string,
): HttpException {
  return new HttpException(
    {
      type: 'about:blank',
      title: HttpStatus[status] ?? 'Error',
      status,
      code,
      detail,
      ...(instance ? { instance } : {}),
    },
    status,
  );
}

@ApiTags('Recovery Center')
@ApiBearerAuth('JWT-auth')
@Controller('api/v1/recovery')
export class RecoveryController {
  constructor(private readonly recoveryService: RecoveryService) {}

  private userId(req: Request): string {
    return (req as any).user?.id ?? 'anonymous';
  }

  private requireUserId(req: Request): string {
    const id = (req as any).user?.id;
    if (!id || id === 'anonymous') {
      throw problemDetails(
        HttpStatus.UNAUTHORIZED,
        RECOVERY_ERROR_CODES.UNAUTHORIZED,
        'Authentication is required to perform this recovery operation.',
        req.originalUrl,
      );
    }
    return id;
  }

  @Get()
  @ApiOperation({
    summary: 'List recovery entries for the authenticated user (issue #122)',
    description:
      'Returns pending, failed, and recoverable operations that require attention. ' +
      'Resolved and dismissed entries are excluded from the default view.',
  })
  @ApiResponse({ status: 200 })
  listEntries(@Query() query: ListRecoveryEntriesDto, @Req() req: Request) {
    return this.recoveryService.listForUser(
      this.userId(req),
      query.state,
      query.limit,
      query.offset,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single recovery entry by ID' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 404 })
  getEntry(@Param('id') id: string, @Req() req: Request) {
    return this.recoveryService.getEntry(id, this.userId(req));
  }

  @Patch(':id/state')
  @ApiOperation({ summary: 'Transition the state of a recovery entry (resolved / dismissed / in_progress)' })
  @ApiResponse({ status: 200 })
  transitionState(
    @Param('id') id: string,
    @Body() dto: TransitionRecoveryStateDto,
    @Req() req: Request,
  ) {
    return this.recoveryService.transition(id, this.userId(req), dto);
  }

  @Post(':id/actions/:actionId')
  @ApiOperation({ summary: 'Execute a recovery action (retry, cancel, view-on-chain)' })
  @ApiResponse({ status: 200 })
  executeAction(
    @Param('id') id: string,
    @Param('actionId') actionId: string,
    @Req() req: Request,
  ) {
    return this.recoveryService.executeAction(id, actionId, this.userId(req));
  }

  @Post(':id/rollback-verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify that a deployment rollback completed successfully (issue #617)',
    description:
      'Re-checks the on-chain and off-chain state of a rolled-back deployment. ' +
      'Returns a verification result; failures are reported as RFC 7807 problem details ' +
      'with a stable error code so clients can retry safely.',
  })
  @ApiResponse({ status: 200, description: 'Rollback verified successfully' })
  @ApiResponse({ status: 401, description: 'RECOVERY_UNAUTHORIZED' })
  @ApiResponse({ status: 403, description: 'RECOVERY_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'RECOVERY_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'RECOVERY_ROLLBACK_NOT_APPLICABLE' })
  @ApiResponse({ status: 422, description: 'RECOVERY_ROLLBACK_VERIFICATION_FAILED' })
  async verifyRollback(
    @Param('id') id: string,
    @Body() body: { deploymentId?: string; expectedVersion?: string } | undefined,
    @Req() req: Request,
  ) {
    const userId = this.requireUserId(req);

    let entry: any;
    try {
      entry = await this.recoveryService.getEntry(id, userId);
    } catch (err: any) {
      const status = err?.status ?? err?.getStatus?.();
      if (status === HttpStatus.FORBIDDEN) {
        throw problemDetails(
          HttpStatus.FORBIDDEN,
          RECOVERY_ERROR_CODES.FORBIDDEN,
          'You are not authorized to verify this recovery entry.',
          req.originalUrl,
        );
      }
      throw problemDetails(
        HttpStatus.NOT_FOUND,
        RECOVERY_ERROR_CODES.NOT_FOUND,
        `Recovery entry ${id} was not found.`,
        req.originalUrl,
      );
    }

    if (entry?.operationType !== OperationType.DEPLOYMENT) {
      throw problemDetails(
        HttpStatus.CONFLICT,
        RECOVERY_ERROR_CODES.ROLLBACK_NOT_APPLICABLE,
        'Rollback verification is only applicable to deployment recovery entries.',
        req.originalUrl,
      );
    }

    try {
      const result = await this.recoveryService.verifyRollback(id, userId, body ?? {});
      return { ...result, verifiedAt: new Date().toISOString() };
    } catch (err: any) {
      const status = err?.status ?? err?.getStatus?.();
      if (status === HttpStatus.FORBIDDEN) {
        throw problemDetails(
          HttpStatus.FORBIDDEN,
          RECOVERY_ERROR_CODES.FORBIDDEN,
          'You are not authorized to verify this rollback.',
          req.originalUrl,
        );
      }
      throw problemDetails(
        HttpStatus.UNPROCESSABLE_ENTITY,
        RECOVERY_ERROR_CODES.ROLLBACK_VERIFICATION_FAILED,
        err?.message ?? 'Rollback verification failed. The operation can be retried.',
        req.originalUrl,
      );
    }
  }

  // Internal/admin — seed a recovery entry (normally emitted by services internally)
  @Post('_seed')
  @ApiOperation({ summary: '[Internal] Register a failed operation in the recovery center' })
  seedEntry(
    @Body() body: { operationId: string; operationType: OperationType; title: string; description: string },
    @Req() req: Request,
  ) {
    return this.recoveryService.registerOperation({ ...body, userId: this.userId(req) });
  }
}
