import { Test, TestingModule } from "@nestjs/testing";
import { SubmissionVerifierController } from "./submission-verifier.controller";
import { SubmissionVerifierService } from "./submission-verifier.service";
import { AuditLogService } from "src/infrastructure/audit/audit-log.service";
import { CanonicalSerializationService } from "./canonical-serialization.service";
import { ReplayProtectionService } from "./replay-protection.service";
import { SignedSubmissionDto } from "./submission-verifier.controller";

describe("SubmissionVerifierController", () => {
  let controller: SubmissionVerifierController;

  const mockVerifier = {
    verifyCanonical: jest.fn(),
    getStatus: jest.fn(),
  };

  const mockAudit = {
    getLogs: jest.fn(),
  };

  const mockCanonical = {
    canonicalize: jest.fn((body: unknown) => ({ canonical: "canonical", digest: "digest" })),
    digest: jest.fn((canonical: string) => "digest"),
  };

  const mockReplay = {
    checkAndRecord: jest.fn().mockResolvedValue(true),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: SubmissionVerifierService, useValue: mockVerifier },
        { provide: AuditLogService, useValue: mockAudit },
        { provide: CanonicalSerializationService, useValue: mockCanonical },
        { provide: ReplayProtectionService, useValue: mockReplay },
      ],
    }).compile();

    controller = module.get<SubmissionVerifierController>(SubmissionVerifierController);
  });

  it("should be defined", () => {
    expect(controller).toBeDefined();
  });

  describe("getStatus", () => {
    it("should return verifier status", () => {
      mockVerifier.getStatus.mockReturnValue({ running: true, enabled: true, interval: 15000, initialization: { state: "idle", attempts: 0 } });
      const result = controller.getStatus();
      expect(result).toEqual({ running: true, enabled: true, interval: 15000, initialization: { state: "idle", attempts: 0 } });
    });
  });

  describe("getLogs", () => {
    it("should return audit logs", () => {
      mockAudit.getLogs.mockReturnValue([{ id: "1", message: "test" }]);
      const result = controller.getLogs();
      expect(result).toEqual([{ id: "1", message: "test" }]);
    });
  });

  describe("canonicalize", () => {
    it("should canonicalize a payload", () => {
      const body = { foo: "bar", baz: 123 };
      mockCanonical.canonicalize.mockReturnValue({ canonical: "canonical", digest: "digest" });
      const result = controller.canonicalize(body);
      expect(result).toEqual({ canonical: "canonical", digest: "digest" });
      expect(mockCanonical.canonicalize).toHaveBeenCalledWith(body);
    });
  });

  describe("verify", () => {
    it("should verify a submission without nonce", async () => {
      const body: SignedSubmissionDto = {
        payload: { value: 100 },
        signature: "0x123",
        signer: "0xabc",
      };

      mockVerifier.verifyCanonical.mockResolvedValue({ ok: true });
      mockCanonical.canonicalize.mockReturnValue("canonical");
      mockCanonical.digest.mockReturnValue("digest");

      const result = await controller.verify(body);
      expect(result).toEqual({ ok: true, digest: "digest" });
      expect(mockVerifier.verifyCanonical).toHaveBeenCalledWith({
        canonical: "canonical",
        digest: "digest",
        signature: "0x123",
        signer: "0xabc",
      });
    });

    it("should verify a submission with nonce (fresh)", async () => {
      const body: SignedSubmissionDto = {
        payload: { value: 100 },
        signature: "0x123",
        signer: "0xabc",
        nonce: "nonce-1",
        issuedAt: "2024-01-01T00:00:00.000Z",
      };

      mockVerifier.verifyCanonical.mockResolvedValue({ ok: true });
      mockReplay.checkAndRecord.mockResolvedValue(true);
      mockCanonical.canonicalize.mockReturnValue("canonical");
      mockCanonical.digest.mockReturnValue("digest");

      const result = await controller.verify(body);
      expect(result).toEqual({ ok: true, digest: "digest" });
      expect(mockReplay.checkAndRecord).toHaveBeenCalledWith({
        nonce: "nonce-1",
        signer: "0xabc",
        digest: "digest",
        issuedAt: "2024-01-01T00:00:00.000Z",
      });
    });

    it("should reject a replayed submission", async () => {
      const body: SignedSubmissionDto = {
        payload: { value: 100 },
        signature: "0x123",
        signer: "0xabc",
        nonce: "nonce-1",
        issuedAt: "2024-01-01T00:00:00.000Z",
      };

      mockVerifier.verifyCanonical.mockResolvedValue({ ok: true });
      mockReplay.checkAndRecord.mockResolvedValue(false);
      mockCanonical.canonicalize.mockReturnValue("canonical");
      mockCanonical.digest.mockReturnValue("digest");

      const result = await controller.verify(body);
      expect(result).toEqual({ ok: false, reason: "replay" as const, digest: "digest" });
    });

    it("should return error when verifyCanonical fails", async () => {
      const body: SignedSubmissionDto = {
        payload: { value: 100 },
        signature: "0x123",
        signer: "0xabc",
      };

      mockVerifier.verifyCanonical.mockResolvedValue({ ok: false, reason: "invalid_signature" });
      mockCanonical.canonicalize.mockReturnValue("canonical");
      mockCanonical.digest.mockReturnValue("digest");

      const result = await controller.verify(body);
      expect(result).toEqual({ ok: false, reason: "invalid_signature", digest: "digest" });
    });
  });
});
