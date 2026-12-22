import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { verifyMessage } from "ethers";
import { WalletStrategy } from "./wallet.strategy";

jest.mock("ethers", () => ({ verifyMessage: jest.fn() }));

describe("WalletStrategy", () => {
  const verifyMessageMock = verifyMessage as jest.MockedFunction<typeof verifyMessage>;
  let strategy: WalletStrategy;
  let challengeService: { extractChallengeId: jest.Mock; consumeChallenge: jest.Mock };
  let walletRepository: { findOne: jest.Mock };
  let jwtService: { sign: jest.Mock; verify: jest.Mock };
  const address = "0x1111111111111111111111111111111111111111";
  const message = "Sign this message to authenticate: challenge-1";

  beforeEach(() => {
    challengeService = { extractChallengeId: jest.fn().mockReturnValue("challenge-1"), consumeChallenge: jest.fn().mockReturnValue({ address }) };
    walletRepository = { findOne: jest.fn().mockResolvedValue(undefined) };
    jwtService = { sign: jest.fn().mockReturnValue("jwt"), verify: jest.fn() };
    verifyMessageMock.mockReset();
    verifyMessageMock.mockReturnValue(address);
    strategy = new WalletStrategy({ get: jest.fn().mockReturnValue(true) } as any, jwtService as any, challengeService as any, {} as any, walletRepository as any);
  });

  it("rejects missing credentials with 400", async () => {
    await expect(strategy.authenticate({})).rejects.toBeInstanceOf(BadRequestException);
  });
  it("rejects an invalid challenge message with 401", async () => {
    challengeService.extractChallengeId.mockReturnValue(null);
    await expect(strategy.authenticate({ message, signature: "sig" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it("rejects an unknown or expired challenge with 401", async () => {
    challengeService.consumeChallenge.mockReturnValue(null);
    await expect(strategy.authenticate({ message, signature: "sig" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it("rejects an invalid signature with 401", async () => {
    verifyMessageMock.mockImplementation(() => { throw new Error("bad signature"); });
    await expect(strategy.authenticate({ message, signature: "sig" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it("rejects a signature from a different address", async () => {
    verifyMessageMock.mockReturnValue("0x2222222222222222222222222222222222222222");
    await expect(strategy.authenticate({ message, signature: "sig" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it("authenticates an unlinked wallet without an email", async () => {
    await expect(strategy.authenticate({ message, signature: "sig" })).resolves.toMatchObject({ token: "jwt", user: { address, role: "user", type: "wallet" } });
    expect(jwtService.sign).toHaveBeenCalled();
  });
  it("only includes a linked user's verified email", async () => {
    walletRepository.findOne.mockResolvedValue({ user: { id: "user-1", email: "alice@example.com", emailVerified: true, role: "admin" } });
    await expect(strategy.authenticate({ message, signature: "sig" })).resolves.toMatchObject({ user: { email: "alice@example.com", role: "admin" } });
  });
  it("consumes a challenge only once", async () => {
    challengeService.consumeChallenge.mockReturnValueOnce({ address }).mockReturnValueOnce(null);
    await strategy.authenticate({ message, signature: "sig" });
    await expect(strategy.authenticate({ message, signature: "sig" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
