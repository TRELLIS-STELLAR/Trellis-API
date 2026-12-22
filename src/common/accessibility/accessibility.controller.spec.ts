import { AccessibilityController } from "./accessibility.controller";
import { transitionAsyncStatus } from "./accessibility.contract";

jest.mock("./accessibility.contract", () => ({
  ...jest.requireActual("./accessibility.contract"),
  transitionAsyncStatus: jest.fn(),
}));

describe("AccessibilityController", () => {
  const controller = new AccessibilityController();

  it.each(["auth", "portfolio", "defi", "notifications", "observability"])(
    "returns a complete suite for %s",
    (domain) => {
      const suite = controller.getDomainSuite(domain as any);
      expect(suite).toHaveProperty("form");
      expect(suite).toHaveProperty("table");
      expect(suite).toHaveProperty("errorRecovery");
      expect(suite).toHaveProperty("workflow");
      expect(suite).toHaveProperty("asyncStatus");
    },
  );

  it("passes the reduced-motion preference to the suite resolver", () => {
    const suite = controller.getDomainSuite("auth", "reduce");
    expect(suite.workflow).toBeDefined();
  });

  it("returns the individual accessibility contracts", () => {
    expect(controller.getDenseForm("auth")).toBeDefined();
    expect(controller.getTableContract("portfolio")).toBeDefined();
    expect(controller.getErrorRecovery("defi")).toBeDefined();
    expect(controller.getWorkflowEnvelope("notifications")).toBeDefined();
    expect(controller.getAsyncStatus("observability")).toBeDefined();
  });

  it("delegates async transitions with the selected domain status", () => {
    const result = { phase: "succeeded" };
    (transitionAsyncStatus as jest.Mock).mockReturnValue(result);
    const dto = { nextPhase: "succeeded" as any, attempt: 1 };

    expect(controller.transitionAsyncStatus("auth", dto)).toBe(result);
    expect(transitionAsyncStatus).toHaveBeenCalledWith(
      expect.anything(),
      "succeeded",
      dto,
    );
  });
});
